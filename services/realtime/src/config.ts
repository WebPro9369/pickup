import type { FastifyServerOptions } from "fastify";
import { loggerOptions } from "./logging.ts";

export interface Limits {
  /** Channels one connection may be subscribed to at once. */
  maxSubscriptions: number;
  /** Open sockets one user may have (tabs, devices). The next one is refused. */
  maxConnectionsPerUser: number;
  /** Bytes allowed to pile up unsent on one socket before it is dropped as a slow consumer. */
  maxBufferedBytes: number;
  /** Client frames: sustained rate and burst, per connection. */
  framesPerSecond: number;
  frameBurst: number;
  /** Rate-limit violations tolerated before the connection is closed. */
  maxViolations: number;
}

export interface Config {
  port: number;
  /** Bearer token Rails presents on POST /publish. */
  internalToken: string;
  /** Secret Rails signs browser tokens with (HS256). */
  jwtSecret: string;
  /** How often idle sockets are pinged, and dropped if they did not answer the previous ping. */
  heartbeatMs: number;
  /** How long before its token expires a connection is told to fetch a new one. */
  tokenWarningMs: number;
  /** On shutdown, clients are asked to reconnect after a random delay up to this, so they don't all return at once. */
  reconnectSpreadMs: number;
  limits: Limits;
  logger: FastifyServerOptions["logger"];
}

const number = (value: string | undefined, fallback: number) => (value === undefined || value === "" ? fallback : Number(value));

// Defaults match web/config/initializers/services.rb.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: number(env.PORT, 4001),
    internalToken: env.INTERNAL_API_TOKEN ?? "dev-internal-token",
    jwtSecret: env.REALTIME_JWT_SECRET ?? "dev-realtime-jwt-secret",
    heartbeatMs: number(env.HEARTBEAT_MS, 30_000),
    tokenWarningMs: number(env.TOKEN_WARNING_MS, 60_000),
    reconnectSpreadMs: number(env.RECONNECT_SPREAD_MS, 3000),
    limits: {
      maxSubscriptions: number(env.MAX_SUBSCRIPTIONS, 20),
      maxConnectionsPerUser: number(env.MAX_CONNECTIONS_PER_USER, 10),
      maxBufferedBytes: number(env.MAX_BUFFERED_BYTES, 1024 * 1024),
      framesPerSecond: number(env.FRAMES_PER_SECOND, 10),
      frameBurst: number(env.FRAME_BURST, 30),
      maxViolations: number(env.MAX_VIOLATIONS, 20),
    },
    logger: loggerOptions(env),
  };
}
