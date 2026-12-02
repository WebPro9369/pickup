import { buildNotifier } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createPool, migrate } from "./db.ts";

const config = loadConfig();
const pool = createPool(config.database);

try {
  // Cheap when there is nothing to do, and it means a `git pull` with a new migration just works.
  await migrate(pool);
} catch (error) {
  console.error(
    `notifier: cannot use database '${config.database.database}': ${(error as Error).message}\n` +
      "Is Postgres running? `bin/setup` creates the database."
  );
  process.exit(1);
}

const notifier = buildNotifier(config, pool);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    notifier.app.log.info(`${signal} received: finishing in-flight sends, then exiting`);
    void notifier
      .stop()
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await notifier.app.listen({ port: config.port, host: "0.0.0.0" });
notifier.start();
const rates = Object.entries(config.rateLimits)
  .map(([channel, limit]) => `${channel} ${limit.perSecond}/s`)
  .join(", ");
notifier.app.log.info(
  `${config.instance}: delivering with concurrency ${config.worker.concurrency}, sharing ${rates} with every other instance, ` +
    `provider at ${config.provider.url}, webhooks to ${notifier.dispatcher.enabled ? config.webhook.url : "(disabled)"}`
);
