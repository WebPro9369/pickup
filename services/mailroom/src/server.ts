import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const { app } = buildApp(config);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

await app.listen({ port: config.port, host: "0.0.0.0" });
app.log.info(`pretending to be an e-mail provider: at most ${config.rateLimit.perSecond} sends/s, receipts to ${config.receiptUrls.join(", ") || "(nowhere)"}`);
