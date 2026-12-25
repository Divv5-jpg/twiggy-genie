/**
 * Starts a local embedded Postgres for development (no Docker/admin needed).
 * Usage: npm run db:start   (keeps running; Ctrl+C to stop)
 * Reads DATABASE_URL from .env.local for port/db/user/password.
 */
import EmbeddedPostgres from "embedded-postgres";
import fs from "node:fs";
import path from "node:path";

const url = new URL(process.env.DATABASE_URL || "postgresql://postgres:twiggy@localhost:5433/twiggy");
const port = Number(url.port || 5433);
const user = decodeURIComponent(url.username || "postgres");
const password = decodeURIComponent(url.password || "twiggy");
const database = url.pathname.replace(/^\//, "") || "twiggy";
const databaseDir = path.resolve(process.cwd(), ".pgdata");

fs.mkdirSync(databaseDir, { recursive: true });

const pg = new EmbeddedPostgres({
  databaseDir,
  user,
  password,
  port,
  persistent: true,
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
});

const alreadyInitialised = fs.existsSync(path.join(databaseDir, "PG_VERSION"));
if (!alreadyInitialised) {
  console.log("[db] initialising embedded Postgres at", databaseDir);
  await pg.initialise();
}

await pg.start();
try {
  await pg.createDatabase(database);
  console.log(`[db] created database ${database}`);
} catch {
  console.log(`[db] database ${database} already exists`);
}

console.log(`[db] Postgres ready on postgresql://${user}:***@localhost:${port}/${database}`);
console.log("[db] Press Ctrl+C to stop.");

const shutdown = async () => {
  try {
    await pg.stop();
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Keep the process alive.
setInterval(() => {}, 1 << 30);
