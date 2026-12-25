import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  ConfigurationError,
  MIN_AUTH_SECRET_LENGTH,
  createSessionToken,
  verifySessionToken,
} from "../src/lib/auth";

const VALID_SECRET = "k".repeat(MIN_AUTH_SECRET_LENGTH);

const env = process.env as Record<string, string | undefined>;

function setEnv(key: "AUTH_SECRET" | "NODE_ENV", value: string | undefined) {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    env[key] = value;
  }
}

describe("AUTH_SECRET production validation", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAuthSecret = process.env.AUTH_SECRET;

  beforeEach(() => {
    setEnv("NODE_ENV", "production");
    setEnv("AUTH_SECRET", undefined);
  });

  afterEach(() => {
    setEnv("NODE_ENV", originalNodeEnv);
    setEnv("AUTH_SECRET", originalAuthSecret);
  });

  it("throws a configuration error when AUTH_SECRET is missing", async () => {
    await expect(createSessionToken("usr_1")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(createSessionToken("usr_1")).rejects.toThrow(/AUTH_SECRET is not set/);
  });

  it("throws a configuration error when AUTH_SECRET is empty", async () => {
    process.env.AUTH_SECRET = "";
    await expect(createSessionToken("usr_1")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(createSessionToken("usr_1")).rejects.toThrow(/AUTH_SECRET is not set/);
  });

  it("throws a configuration error when AUTH_SECRET is shorter than 32 characters", async () => {
    process.env.AUTH_SECRET = "short-secret";
    await expect(createSessionToken("usr_1")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(createSessionToken("usr_1")).rejects.toThrow(/too short/);
  });

  it("never puts the configured secret in the error message", async () => {
    process.env.AUTH_SECRET = "leaky-secret-value";
    const err = await createSessionToken("usr_1").catch((e: Error) => e);
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as Error).message).not.toContain("leaky-secret-value");
  });

  it("signs and verifies a session with a valid production secret", async () => {
    process.env.AUTH_SECRET = VALID_SECRET;
    const token = await createSessionToken("usr_prod");
    await expect(verifySessionToken(token)).resolves.toBe("usr_prod");
  });

  it("rejects a token signed with a different secret", async () => {
    process.env.AUTH_SECRET = VALID_SECRET;
    const token = await createSessionToken("usr_prod");
    process.env.AUTH_SECRET = "z".repeat(MIN_AUTH_SECRET_LENGTH);
    await expect(verifySessionToken(token)).resolves.toBeNull();
  });

  it("fails session verification loudly when production config is broken", async () => {
    process.env.AUTH_SECRET = VALID_SECRET;
    const token = await createSessionToken("usr_prod");
    delete process.env.AUTH_SECRET;
    await expect(verifySessionToken(token)).rejects.toBeInstanceOf(ConfigurationError);
  });
});

describe("AUTH_SECRET development fallback", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAuthSecret = process.env.AUTH_SECRET;

  beforeEach(() => {
    setEnv("NODE_ENV", "development");
    setEnv("AUTH_SECRET", undefined);
  });

  afterEach(() => {
    setEnv("NODE_ENV", originalNodeEnv);
    setEnv("AUTH_SECRET", originalAuthSecret);
  });

  it("works without AUTH_SECRET in development", async () => {
    const token = await createSessionToken("usr_dev");
    await expect(verifySessionToken(token)).resolves.toBe("usr_dev");
  });

  it("uses AUTH_SECRET in development when it is set", async () => {
    process.env.AUTH_SECRET = VALID_SECRET;
    const token = await createSessionToken("usr_dev2");
    await expect(verifySessionToken(token)).resolves.toBe("usr_dev2");
  });
});
