import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const { poolInstances } = vi.hoisted(() => ({ poolInstances: [] as any[] }));

vi.mock("pg", () => {
  class Pool {
    options: unknown;
    connect = vi.fn();
    end = vi.fn(async () => {});

    constructor(options: unknown) {
      this.options = options;
      poolInstances.push(this);
    }
  }
  return { Pool };
});

import {
  ADMIN_URL_VAR,
  AdminDatabaseConfigError,
  adminConnectionString,
  createAdminPool,
  withAdminPool,
} from "../scripts/admin-db";

const RUNTIME_URL = "postgresql://runtime_user@runtime.example/db";
const ADMIN_URL = "postgresql://owner_user@admin.example/db";

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), "utf8");
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("admin database configuration", () => {
  let savedRuntime: string | undefined;
  let savedAdmin: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    poolInstances.length = 0;
    savedRuntime = process.env.DATABASE_URL;
    savedAdmin = process.env[ADMIN_URL_VAR];
    delete process.env.DATABASE_URL;
    delete process.env[ADMIN_URL_VAR];
  });

  afterEach(() => {
    if (savedRuntime === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedRuntime;
    if (savedAdmin === undefined) delete process.env[ADMIN_URL_VAR];
    else process.env[ADMIN_URL_VAR] = savedAdmin;
  });

  it("fails with a clear configuration error when DATABASE_URL_ADMIN is missing", () => {
    let caught: unknown;
    try {
      adminConnectionString();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdminDatabaseConfigError);
    const err = caught as AdminDatabaseConfigError;
    expect(err.name).toBe("AdminDatabaseConfigError");
    expect(err.message).toContain("DATABASE_URL_ADMIN");
    expect(err.message).toContain("twiggy_owner");
  });

  it("does not fall back to DATABASE_URL when DATABASE_URL_ADMIN is missing", () => {
    process.env.DATABASE_URL = RUNTIME_URL;
    expect(() => adminConnectionString()).toThrow(AdminDatabaseConfigError);
    expect(() => createAdminPool()).toThrow(AdminDatabaseConfigError);
    expect(poolInstances.length).toBe(0);
  });

  it("does not leak DATABASE_URL in the error message", () => {
    process.env.DATABASE_URL = RUNTIME_URL;
    let message = "";
    try {
      createAdminPool();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("runtime_user");
    expect(message).not.toContain(RUNTIME_URL);
  });

  it("treats a blank DATABASE_URL_ADMIN as missing", () => {
    process.env[ADMIN_URL_VAR] = "   ";
    expect(() => adminConnectionString()).toThrow(AdminDatabaseConfigError);
    expect(() => createAdminPool()).toThrow(AdminDatabaseConfigError);
  });

  it("creates the admin pool from DATABASE_URL_ADMIN only", () => {
    process.env.DATABASE_URL = RUNTIME_URL;
    process.env[ADMIN_URL_VAR] = ADMIN_URL;

    const pool = createAdminPool();

    expect(poolInstances.length).toBe(1);
    expect(pool).toBe(poolInstances[0]);
    const options = poolInstances[0].options as { connectionString: string; ssl?: unknown };
    expect(options.connectionString).toBe(ADMIN_URL);
    expect(options.connectionString).not.toBe(RUNTIME_URL);
    expect(options.ssl).toBeUndefined();
  });

  it("enables ssl for the admin pool when sslmode=require is in the URL", () => {
    process.env[ADMIN_URL_VAR] = "postgresql://owner_user@admin.example/db?sslmode=require";
    createAdminPool();
    const options = poolInstances[0].options as { ssl?: { rejectUnauthorized: boolean } };
    expect(options.ssl).toEqual({ rejectUnauthorized: false });
  });
});

describe("admin pool cleanup", () => {
  let savedAdmin: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    poolInstances.length = 0;
    savedAdmin = process.env[ADMIN_URL_VAR];
    process.env[ADMIN_URL_VAR] = ADMIN_URL;
  });

  afterEach(() => {
    if (savedAdmin === undefined) delete process.env[ADMIN_URL_VAR];
    else process.env[ADMIN_URL_VAR] = savedAdmin;
  });

  it("closes the pool after the work succeeds", async () => {
    const result = await withAdminPool(async (pool) => {
      expect(pool).toBe(poolInstances[0]);
      return "ok";
    });

    expect(result).toBe("ok");
    expect(poolInstances.length).toBe(1);
    expect(poolInstances[0].end).toHaveBeenCalledTimes(1);
  });

  it("closes the pool when the work throws, then rethrows the same error", async () => {
    const boom = new Error("write failed");

    await expect(
      withAdminPool(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(poolInstances.length).toBe(1);
    expect(poolInstances[0].end).toHaveBeenCalledTimes(1);
  });

  it("creates no pool when DATABASE_URL_ADMIN is missing", async () => {
    delete process.env[ADMIN_URL_VAR];

    await expect(withAdminPool(async () => "never")).rejects.toBeInstanceOf(
      AdminDatabaseConfigError,
    );
    expect(poolInstances.length).toBe(0);
  });
});

describe("connection separation", () => {
  it("seed uses the admin pool and not the runtime pool", () => {
    const src = readRepoFile("scripts/seed.ts");
    expect(src).toContain("withAdminPool");
    expect(src).toContain("./admin-db");
    expect(src).not.toMatch(/\bgetPool\b/);
    expect(src).not.toContain("src/lib/db");
    // The bare runtime variable name must not appear (DATABASE_URL_ADMIN is fine).
    expect(src).not.toMatch(/\bDATABASE_URL\b/);
  });

  it("runtime source never references the admin connection or admin module", () => {
    const files = listSourceFiles(path.join(process.cwd(), "src"));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => {
      const src = fs.readFileSync(file, "utf8");
      return (
        src.includes("DATABASE_URL_ADMIN") ||
        src.includes("admin-db") ||
        src.includes("createAdminPool") ||
        src.includes("withAdminPool")
      );
    });
    expect(offenders).toEqual([]);
  });

  it("the runtime pool reads DATABASE_URL only", () => {
    const src = readRepoFile("src/lib/db.ts");
    expect(src).toContain("process.env.DATABASE_URL");
    expect(src).not.toContain("DATABASE_URL_ADMIN");
  });

  it(".env.example documents both variables as empty placeholders", () => {
    const src = readRepoFile(".env.example");
    expect(src).toMatch(/^DATABASE_URL=$/m);
    expect(src).toMatch(/^DATABASE_URL_ADMIN=$/m);
  });
});
