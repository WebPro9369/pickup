import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { DatabaseConfig } from "./config.ts";

export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export function createPool(config: DatabaseConfig): pg.Pool {
  if (config.schema && !SAFE_IDENTIFIER.test(config.schema)) throw new Error(`Unsafe schema name: ${config.schema}`);

  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    max: config.poolSize,
    // Every connection in the pool works inside the configured schema.
    options: config.schema ? `-c search_path=${config.schema}` : undefined,
  });

  // The pool emits "error" when a connection it is holding idle dies (Postgres
  // restarted, a network blip). With no listener that is an uncaught exception.
  // The pool has already discarded the connection; the next query opens a new one.
  pool.on("error", (error) => {
    console.error(`notifier: lost an idle database connection (${error.message}); it will be replaced`);
  });

  return pool;
}

/** Runs `work` in a transaction on one connection; rolls back if it throws. */
export async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Creates the database if it does not exist yet. Safe to call concurrently. */
export async function ensureDatabase(config: DatabaseConfig): Promise<boolean> {
  if (!SAFE_IDENTIFIER.test(config.database)) throw new Error(`Unsafe database name: ${config.database}`);

  const admin = new pg.Client({ host: config.host, port: config.port, user: config.user, password: config.password, database: "postgres" });
  await admin.connect();
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [config.database]);
    if (existing.rowCount) return false;

    await admin.query(`CREATE DATABASE ${config.database}`);
    return true;
  } catch (error) {
    // Someone else created it between our check and our CREATE.
    const code = (error as { code?: string }).code;
    if (code === "42P04" || code === "23505") return false;
    throw error;
  } finally {
    await admin.end();
  }
}

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
// Arbitrary constant: serialises migration runs that target the same database.
const MIGRATION_LOCK = 4_002_001;

/**
 * Applies every migrations/*.sql file that has not run yet, in name order,
 * each in its own transaction. Returns the names it applied.
 */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const applied: string[] = [];

  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((row) => row.name));

    for (const name of files) {
      if (done.has(name)) continue;

      const sql = await readFile(new URL(name, MIGRATIONS_DIR), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(name);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }

  return applied;
}
