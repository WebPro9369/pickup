// Creates the notifier's database if needed and brings its schema up to date.
// Run by bin/setup; safe to run again at any time.
import { loadDatabaseConfig } from "../config.ts";
import { createPool, ensureDatabase, migrate } from "../db.ts";

const config = loadDatabaseConfig();

try {
  if (await ensureDatabase(config)) console.log(`Created database '${config.database}'`);

  const pool = createPool(config);
  try {
    for (const name of await migrate(pool)) console.log(`Applied ${name}`);
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(`Could not set up the notifier database '${config.database}': ${(error as Error).message}`);
  process.exit(1);
}
