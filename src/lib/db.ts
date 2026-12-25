import { Pool, type PoolClient, type QueryResultRow, types } from "pg";

declare global {
  // eslint-disable-next-line no-var
  var __twiggyPool: Pool | undefined;
}

export function getPool(): Pool {
  if (!globalThis.__twiggyPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is not set. Copy .env.example to .env.local and start Postgres.");
    }
    globalThis.__twiggyPool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 10_000,
      ssl: /sslmode=require/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
    });
  }
  return globalThis.__twiggyPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await getPool().query<T>(text, params);
  return res.rows;
}

export async function one<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

/** Run a callback inside a single transaction. Rolls back on error. */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw err;
  } finally {
    client.release();
  }
}

export const transaction = withTransaction;

// Convert PostgreSQL NUMERIC columns to JavaScript numbers at the driver level.
types.setTypeParser(1700, (value) => (value === null ? null : Number(value)));
