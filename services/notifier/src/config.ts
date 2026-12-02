import type { FastifyServerOptions } from "fastify";
import type { Channel } from "./channels.ts";
import { loggerOptions } from "./logging.ts";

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
  /**
   * How long after a send the provider's search is guaranteed to show the message.
   * Until then, "not found" proves nothing. Must be at least the provider's promise.
   */
  lookupSlaMs: number;
  /** How long to wait for a delivery receipt before asking the provider ourselves. */
  receiptTimeoutMs: number;
  /** How long to keep asking before leaving a notification as "sent, never confirmed". */
  receiptGiveUpMs: number;
  /** A digest bucket is closed early once it holds this many notifications. */
  digestMaxItems: number;
}

export interface ProviderConfig {
  url: string;
  apiKey: string;
  /** Secret the provider signs its delivery receipts with. */
  receiptSecret: string;
  /** Timeout for status lookups (reads), which are safe to repeat. */
  lookupTimeoutMs: number;
}

export interface MaintenanceConfig {
  /** How long finished notifications and delivered webhook events are kept. Dead letters are kept three times as long. */
  retentionMs: number;
  /** How often the purge runs - on one instance at a time, whichever claims it. */
  intervalMs: number;
}

/**
 * How the workers tune their own speed to what the provider can take.
 * Two knobs are turned, per channel: the shared sending rate (all instances,
 * in Postgres) and this instance's own limit on sends in flight.
 */
export interface AdaptiveConfig {
  enabled: boolean;
  /** How often a channel's rate may be changed, across all instances. */
  intervalMs: number;
  /** How far back the measurements a decision is based on go. */
  windowMs: number;
  /** No decision is taken on fewer sends than this (429s excepted: one is enough). */
  minSamples: number;
  /** The 95th-percentile send time we are content with. Twice this counts as struggling. */
  targetLatencyMs: number;
  /** Share of sends failing (temporarily, or without an answer) that counts as struggling. */
  errorThreshold: number;
  /** The rate is multiplied by this when the provider rate limits us. */
  backoffFactor: number;
  /** ...and by this when it is merely struggling. */
  easeFactor: number;
  /** When healthy and held back by the rate, it is raised by this share of the ceiling. */
  recoveryFraction: number;
  /** The rate never goes below this share of the ceiling. */
  minRateFraction: number;
  /** After a circuit breaker closes again, the rate restarts from this share of the ceiling. */
  slowStartFraction: number;
}

export interface RateLimitConfig {
  /** Sends per second the provider lets us make, averaged - across every notifier instance. This is the ceiling; see AdaptiveConfig. */
  perSecond: number;
  /** How many sends may go out back to back before the average applies. */
  burst: number;
}

export interface BreakerConfig {
  /** Consecutive failed sends that open the breaker. */
  failureThreshold: number;
  /** How long the breaker stays open before letting one trial send through. */
  cooldownMs: number;
  /** If the instance running the trial has not reported back after this long, another may take over. */
  trialTimeoutMs: number;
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
  /** Names this instance in leases and logs. Several instances share one database. */
  instance: string;
  /** Log every call into the store (TRACE_STORE=1): which parts of src/store.ts run, and when. */
  traceStore: boolean;
  port: number;
  /** Bearer token Rails presents on every request. */
  internalToken: string;
  database: DatabaseConfig;
  worker: WorkerConfig;
  /** One allowance per channel: the provider limits e-mail, push and SMS separately. */
  rateLimits: Record<Channel, RateLimitConfig>;
  adaptive: AdaptiveConfig;
  /** Thresholds for the circuit breakers. Each channel has its own breaker; a broken SMS gateway says nothing about e-mail. */
  breaker: BreakerConfig;
  maintenance: MaintenanceConfig;
  webhook: WebhookConfig;
  provider: ProviderConfig;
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

// Defaults match web/config/initializers/services.rb and services/mailroom/src/config.ts.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = number(env.PORT, 4002);
  return {
    instance: env.NOTIFIER_INSTANCE ?? `notifier-${port}`,
    traceStore: env.TRACE_STORE === "1",
    port,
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
      lookupSlaMs: number(env.PROVIDER_LOOKUP_SLA_MS, 5000),
      receiptTimeoutMs: number(env.RECEIPT_TIMEOUT_MS, 10_000),
      receiptGiveUpMs: number(env.RECEIPT_GIVE_UP_MS, 5 * 60_000),
      digestMaxItems: number(env.DIGEST_MAX_ITEMS, 20),
    },
    // Each a notch below what the provider allows (e-mail 5/s, push 25/s, SMS 2/s): our
    // clock and its clock are not the same clock, and running right at the limit means
    // tripping it now and then.
    rateLimits: {
      email: { perSecond: number(env.EMAIL_RATE_PER_SECOND, 4.5), burst: number(env.EMAIL_RATE_BURST, 8) },
      push: { perSecond: number(env.PUSH_RATE_PER_SECOND, 22), burst: number(env.PUSH_RATE_BURST, 40) },
      sms: { perSecond: number(env.SMS_RATE_PER_SECOND, 1.8), burst: number(env.SMS_RATE_BURST, 4) },
    },
    breaker: {
      failureThreshold: number(env.BREAKER_FAILURE_THRESHOLD, 5),
      cooldownMs: number(env.BREAKER_COOLDOWN_MS, 10_000),
      trialTimeoutMs: number(env.BREAKER_TRIAL_TIMEOUT_MS, 15_000),
    },
    adaptive: {
      enabled: env.ADAPTIVE_RATES !== "off",
      intervalMs: number(env.ADAPTIVE_INTERVAL_MS, 5000),
      windowMs: number(env.ADAPTIVE_WINDOW_MS, 30_000),
      minSamples: number(env.ADAPTIVE_MIN_SAMPLES, 5),
      targetLatencyMs: number(env.ADAPTIVE_TARGET_LATENCY_MS, 800),
      errorThreshold: number(env.ADAPTIVE_ERROR_THRESHOLD, 0.3),
      backoffFactor: number(env.ADAPTIVE_BACKOFF_FACTOR, 0.7),
      easeFactor: number(env.ADAPTIVE_EASE_FACTOR, 0.85),
      recoveryFraction: number(env.ADAPTIVE_RECOVERY_FRACTION, 0.1),
      minRateFraction: number(env.ADAPTIVE_MIN_RATE_FRACTION, 0.1),
      slowStartFraction: number(env.ADAPTIVE_SLOW_START_FRACTION, 0.25),
    },
    maintenance: {
      retentionMs: number(env.RETENTION_DAYS, 14) * 24 * 60 * 60 * 1000,
      intervalMs: number(env.MAINTENANCE_INTERVAL_MS, 10 * 60_000),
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
    provider: {
      url: env.MAILROOM_URL ?? "http://localhost:4010",
      apiKey: env.MAILROOM_API_KEY ?? "dev-mailroom-key",
      receiptSecret: env.MAILROOM_RECEIPT_SECRET ?? "dev-mailroom-receipt-secret",
      lookupTimeoutMs: number(env.PROVIDER_LOOKUP_TIMEOUT_MS, 2000),
    },
    logger: loggerOptions(env),
  };
}
