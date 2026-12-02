import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const { app } = buildApp(config);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

await app.listen({ port: config.port, host: "0.0.0.0" });
const limits = Object.entries(config.rateLimits).map(([channel, limit]) => `${channel} ${limit.perSecond}/s`).join(", ");
app.log.info(`pretending to be a messaging provider (${limits}), receipts to ${config.receiptUrls.join(", ") || "(nowhere)"}`);
