import type { FastifyServerOptions } from "fastify";
import { loggerOptions } from "./logging.ts";
import type { Chaos } from "./provider.ts";

export interface DatabaseConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database: string;
  /** Postgres schema to work in. Tests use one schema per file; everything else uses `public`. */
  schema?: string;
  poolSize: number;
}

export interface WorkerConfig {
  /** How many e-mails may be with the provider at once. */
  concurrency: number;
  /** How often an idle worker looks for due work. Enqueueing also wakes it immediately. */
  pollMs: number;
  /** How long a claimed notification stays invisible to other workers. Must outlast one send. */
  leaseMs: number;
  /** Total tries, the first one included, before a notification is marked failed. */
  maxAttempts: number;
  /** Retry delays grow as backoffBaseMs * 2^(attempt - 1), capped at backoffCapMs, with full jitter. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** How long we wait for the provider before giving up on a send. */
  providerTimeoutMs: number;
}

export interface RateLimitConfig {
  /** Sends per second the provider lets us make, averaged. */
  perSecond: number;
  /** How many sends may go out back to back before the average applies. */
  burst: number;
}

export interface BreakerConfig {
  /** Consecutive failed sends that open the breaker. */
  failureThreshold: number;
  /** How long the breaker stays open before letting one trial send through. */
  cooldownMs: number;
}

export interface WebhookConfig {
  /** Where status callbacks are POSTed. Empty disables them. */
  url: string;
  /** Shared secret for the X-Pickup-Signature header. */
  secret: string;
  timeoutMs: number;
  maxAttempts: number;
  pollMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
}

export interface Config {
  port: number;
  /** Bearer token Rails presents on every request. */
  internalToken: string;
  database: DatabaseConfig;
  worker: WorkerConfig;
  rateLimit: RateLimitConfig;
  breaker: BreakerConfig;
  webhook: WebhookConfig;
  /** How the fake provider misbehaves. Can be changed at runtime through PUT /chaos. */
  chaos: Chaos;
  logger: FastifyServerOptions["logger"];
}

const number = (value: string | undefined, fallback: number) => (value === undefined || value === "" ? fallback : Number(value));

export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  return {
    // Same variables the Rails app reads, so one .env configures both.
    host: env.DB_HOST || undefined,
    port: env.DB_PORT ? Number(env.DB_PORT) : undefined,
    user: env.DB_USER || undefined,
    password: env.DB_PASSWORD || undefined,
    database: env.NOTIFIER_DATABASE ?? `pickup_notifier_${env.NODE_ENV === "test" ? "test" : "development"}`,
    poolSize: number(env.DB_POOL, 10),
  };
}

// Defaults match web/config/initializers/services.rb. The provider is a little
// unreliable out of the box, like a real one on a bad day.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: number(env.PORT, 4002),
    internalToken: env.INTERNAL_API_TOKEN ?? "dev-internal-token",
    database: loadDatabaseConfig(env),
    worker: {
      concurrency: number(env.WORKER_CONCURRENCY, 4),
      pollMs: number(env.WORKER_POLL_MS, 1000),
      leaseMs: number(env.WORKER_LEASE_MS, 30_000),
      maxAttempts: number(env.WORKER_MAX_ATTEMPTS, 6),
      backoffBaseMs: number(env.WORKER_BACKOFF_BASE_MS, 1000),
      backoffCapMs: number(env.WORKER_BACKOFF_CAP_MS, 60_000),
      providerTimeoutMs: number(env.PROVIDER_TIMEOUT_MS, 1500),
    },
    rateLimit: {
      perSecond: number(env.PROVIDER_RATE_PER_SECOND, 5),
      burst: number(env.PROVIDER_RATE_BURST, 10),
    },
    breaker: {
      failureThreshold: number(env.BREAKER_FAILURE_THRESHOLD, 5),
      cooldownMs: number(env.BREAKER_COOLDOWN_MS, 10_000),
    },
    webhook: {
      url: env.WEBHOOK_URL ?? "http://localhost:3000/internal/notification_events",
      secret: env.NOTIFIER_WEBHOOK_SECRET ?? "dev-notifier-webhook-secret",
      timeoutMs: number(env.WEBHOOK_TIMEOUT_MS, 3000),
      maxAttempts: number(env.WEBHOOK_MAX_ATTEMPTS, 8),
      pollMs: number(env.WEBHOOK_POLL_MS, 1000),
      backoffBaseMs: number(env.WEBHOOK_BACKOFF_BASE_MS, 1000),
      backoffCapMs: number(env.WEBHOOK_BACKOFF_CAP_MS, 60_000),
    },
    chaos: {
      failureRate: number(env.PROVIDER_FAILURE_RATE, 0.15),
      ghostRate: number(env.PROVIDER_GHOST_RATE, 0.05),
      minLatencyMs: number(env.PROVIDER_MIN_LATENCY_MS, 30),
      maxLatencyMs: number(env.PROVIDER_MAX_LATENCY_MS, 400),
    },
    logger: loggerOptions(env),
  };
}
