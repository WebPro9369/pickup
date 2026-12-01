import { randomBytes } from "node:crypto";
import pg from "pg";
import { buildNotifier, type Notifier, type NotifierOverrides } from "../src/app.ts";
import { loadDatabaseConfig, type Config } from "../src/config.ts";
import { createPool, ensureDatabase, migrate } from "../src/db.ts";
import type { NewNotification } from "../src/store.ts";

export const INTERNAL_TOKEN = "test-internal-token";
export const WEBHOOK_SECRET = "test-webhook-secret";
export const WEBHOOK_URL = "http://rails.test/internal/notification_events";
export const authorized = { authorization: `Bearer ${INTERNAL_TOKEN}` };

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/**
 * Fast, deterministic settings: retries are due immediately, nothing is rate
 * limited, the breaker effectively never opens, and the provider is healthy.
 * Tests override the one thing they are about.
 */
export function testConfig(overrides: DeepPartial<Config> = {}): Config {
  const base: Config = {
    port: 0,
    internalToken: INTERNAL_TOKEN,
    database: loadDatabaseConfig({ ...process.env, NODE_ENV: "test" }),
    worker: { concurrency: 4, pollMs: 20, leaseMs: 5000, maxAttempts: 3, backoffBaseMs: 0, backoffCapMs: 0, providerTimeoutMs: 50 },
    rateLimit: { perSecond: 10_000, burst: 10_000 },
    breaker: { failureThreshold: 1000, cooldownMs: 50 },
    webhook: { url: WEBHOOK_URL, secret: WEBHOOK_SECRET, timeoutMs: 100, maxAttempts: 3, pollMs: 20, backoffBaseMs: 0, backoffCapMs: 0 },
    chaos: { failureRate: 0, ghostRate: 0, minLatencyMs: 0, maxLatencyMs: 0 },
    logger: false,
  };
  return {
    ...base,
    ...overrides,
    database: { ...base.database, ...overrides.database },
    worker: { ...base.worker, ...overrides.worker },
    rateLimit: { ...base.rateLimit, ...overrides.rateLimit },
    breaker: { ...base.breaker, ...overrides.breaker },
    webhook: { ...base.webhook, ...overrides.webhook },
    chaos: { ...base.chaos, ...overrides.chaos },
  } as Config;
}

export interface TestDatabase {
  pool: pg.Pool;
  /** Empties every table. Call between tests. */
  reset(): Promise<void>;
  /** Drops the schema and closes the pool. Call once, after the last test. */
  drop(): Promise<void>;
}

/**
 * A private, migrated Postgres schema inside the test database, so test files
 * can run in parallel without seeing each other's rows.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const config = loadDatabaseConfig({ ...process.env, NODE_ENV: "test" });
  await ensureDatabase(config);

  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = createPool({ ...config, poolSize: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);

  const pool = createPool({ ...config, schema, poolSize: 8 });
  await migrate(pool);

  return {
    pool,
    reset: async () => void (await pool.query("TRUNCATE notifications CASCADE")),
    drop: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

export function newNotification(overrides: Partial<NewNotification> = {}): NewNotification {
  return {
    reference: "42",
    recipient: { user_id: 1, email: "maya@example.com", name: "Maya" },
    template: "participant_joined",
    data: { participant_name: "Sam", event_title: "Sunday basketball" },
    subject: "Sam joined Sunday basketball",
    body: 'Sam is in for "Sunday basketball".',
    ...overrides,
  };
}

export const requestBody = {
  to: { user_id: 1, email: "maya@example.com", name: "Maya" },
  template: "participant_joined",
  data: { participant_name: "Sam", event_title: "Sunday basketball", event_id: 3 },
  reference: "42",
};

/** A notifier whose background loops are NOT running: tests call `worker.tick()` / `dispatcher.tick()` themselves. */
export function testNotifier(db: TestDatabase, config: DeepPartial<Config> = {}, overrides: NotifierOverrides = {}): Notifier {
  return buildNotifier(testConfig(config), db.pool, overrides);
}

/** Runs the worker until the queue has nothing due and nothing in flight. Returns how many claims it made. */
export async function drain(notifier: Notifier, maxRounds = 20): Promise<number> {
  let claimed = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    const batch = await notifier.worker.tick();
    await notifier.worker.idle();
    if (batch === 0) return claimed;
    claimed += batch;
  }
  throw new Error(`Queue still busy after ${maxRounds} rounds`);
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A stand-in for `fetch` that records webhook calls and answers with the given statuses in turn (the last one repeats). */
export function fakeFetch(...statuses: Array<number | Error>) {
  const requests: RecordedRequest[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    const outcome = statuses.length > 1 ? statuses.shift()! : (statuses[0] ?? 200);
    if (outcome instanceof Error) throw outcome;
    return new Response(null, { status: outcome });
  }) as typeof globalThis.fetch;

  return { fetch, requests };
}
