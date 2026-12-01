import type { FastifyServerOptions } from "fastify";
import { loggerOptions } from "./logging.ts";

export interface Config {
  port: number;
  /** Bearer token Rails presents on POST /publish. */
  internalToken: string;
  /** Secret Rails signs browser tokens with (HS256). */
  jwtSecret: string;
  /** How often idle sockets are pinged, and dropped if they did not answer the previous ping. */
  heartbeatMs: number;
  logger: FastifyServerOptions["logger"];
}

// Defaults match web/config/initializers/services.rb.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 4001),
    internalToken: env.INTERNAL_API_TOKEN ?? "dev-internal-token",
    jwtSecret: env.REALTIME_JWT_SECRET ?? "dev-realtime-jwt-secret",
    heartbeatMs: Number(env.HEARTBEAT_MS ?? 30_000),
    logger: loggerOptions(env),
  };
}

