import type { FastifyServerOptions } from "fastify";
import { loggerOptions } from "./logging.ts";
import type { Chaos } from "./provider.ts";

export interface Config {
  port: number;
  /** Bearer token Rails presents on every request. */
  internalToken: string;
  /** How long we wait for the e-mail provider before giving up on a send. */
  providerTimeoutMs: number;
  /** How the fake provider misbehaves. Can be changed at runtime through PUT /chaos. */
  chaos: Chaos;
  logger: FastifyServerOptions["logger"];
}

// Defaults match web/config/initializers/services.rb. The provider is a little
// unreliable out of the box, like a real one on a bad day.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 4002),
    internalToken: env.INTERNAL_API_TOKEN ?? "dev-internal-token",
    providerTimeoutMs: Number(env.PROVIDER_TIMEOUT_MS ?? 1500),
    chaos: {
      failureRate: Number(env.PROVIDER_FAILURE_RATE ?? 0.15),
      ghostRate: Number(env.PROVIDER_GHOST_RATE ?? 0.05),
      minLatencyMs: Number(env.PROVIDER_MIN_LATENCY_MS ?? 30),
      maxLatencyMs: Number(env.PROVIDER_MAX_LATENCY_MS ?? 400),
    },
    logger: loggerOptions(env),
  };
}

