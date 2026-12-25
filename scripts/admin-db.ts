/**
 * Administrative database connection for scripts (seed and other maintenance).
 *
 * This module is for scripts only. The runtime application must never import it.
 * Runtime code uses DATABASE_URL through src/lib/db.ts, with the least-privilege
 * role (twiggy_app). Administrative scripts use DATABASE_URL_ADMIN with the
 * owner role (twiggy_owner).
 *
 * There is no fallback: a missing DATABASE_URL_ADMIN is a configuration error.
 * The runtime URL is never used here, so a seed cannot run with app rights and
 * cannot silently write with the wrong role.
 */
import { Pool } from "pg";

/** Configuration error for administrative database access. */
export class AdminDatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminDatabaseConfigError";
  }
}

export const ADMIN_URL_VAR = "DATABASE_URL_ADMIN";

/**
 * Returns the administrative connection string from DATABASE_URL_ADMIN.
 * Throws AdminDatabaseConfigError when it is missing or blank.
 * Never prints or returns the value in an error message.
 */
export function adminConnectionString(): string {
  const value = process.env[ADMIN_URL_VAR];
  if (!value || value.trim() === "") {
    throw new AdminDatabaseConfigError(
      `${ADMIN_URL_VAR} is not set. Administrative scripts need a connection with ` +
        "owner rights (twiggy_owner). Set " +
        `${ADMIN_URL_VAR} in .env.local. ` +
        "The runtime DATABASE_URL is not used as a fallback.",
    );
  }
  return value;
}

/**
 * Creates a small pool for administrative work. The caller owns the pool and
 * must close it with pool.end(). Prefer withAdminPool(), which always closes it.
 */
export function createAdminPool(): Pool {
  const connectionString = adminConnectionString();
  return new Pool({
    connectionString,
    max: 2,
    idleTimeoutMillis: 10_000,
    ssl: /sslmode=require/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
  });
}

/**
 * Runs fn with an administrative pool and always closes the pool afterwards,
 * on success and on error.
 */
export async function withAdminPool<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = createAdminPool();
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}
