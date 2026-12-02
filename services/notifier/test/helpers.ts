import { randomBytes } from "node:crypto";
import pg from "pg";
import { buildNotifier, type Notifier, type NotifierOverrides } from "../src/app.ts";
import { loadDatabaseConfig, type Config } from "../src/config.ts";
import { createPool, ensureDatabase, migrate } from "../src/db.ts";
import type { Channel } from "../src/channels.ts";
import { ProviderError, type OutboundMessage, type Provider, type ProviderMessage } from "../src/provider.ts";
import { NotificationStore, type Delivery, type NewNotification, type NotificationDetails } from "../src/store.ts";
import { compose } from "../src/templates.ts";

export const INTERNAL_TOKEN = "test-internal-token";
export const WEBHOOK_SECRET = "test-webhook-secret";
export const RECEIPT_SECRET = "test-receipt-secret";
export const WEBHOOK_URL = "http://rails.test/internal/notification_events";
export const authorized = { authorization: `Bearer ${INTERNAL_TOKEN}` };

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/**
 * Fast, deterministic settings: retries and lookups are due immediately,
 * nothing is rate limited, and the breaker effectively never opens.
 * Tests override the one thing they are about.
 */
export function testConfig(overrides: DeepPartial<Config> = {}): Config {
  const base: Config = {
    instance: "notifier-test",
    traceStore: false,
    port: 0,
    internalToken: INTERNAL_TOKEN,
    database: loadDatabaseConfig({ ...process.env, NODE_ENV: "test" }),
    worker: { concurrency: 4, pollMs: 20, leaseMs: 5000, maxAttempts: 3, backoffBaseMs: 0, backoffCapMs: 0, providerTimeoutMs: 50, lookupSlaMs: 0, receiptTimeoutMs: 60_000, receiptGiveUpMs: 300_000, digestMaxItems: 20 },
    rateLimits: {
      email: { perSecond: 10_000, burst: 10_000 },
      push: { perSecond: 10_000, burst: 10_000 },
      sms: { perSecond: 10_000, burst: 10_000 },
    },
    // Off unless a test is about it: a rate that moves by itself makes every other test harder to read.
    adaptive: {
      enabled: false, intervalMs: 0, windowMs: 60_000, minSamples: 3, targetLatencyMs: 100, errorThreshold: 0.3,
      backoffFactor: 0.5, easeFactor: 0.8, recoveryFraction: 0.25, minRateFraction: 0.1, slowStartFraction: 0.25,
    },
    // Housekeeping only runs when a test asks for it.
    maintenance: { retentionMs: 14 * 24 * 60 * 60 * 1000, intervalMs: 60 * 60 * 1000 },
    breaker: { failureThreshold: 1000, cooldownMs: 50, trialTimeoutMs: 5000 },
    webhook: { url: WEBHOOK_URL, secret: WEBHOOK_SECRET, timeoutMs: 100, maxAttempts: 3, pollMs: 20, backoffBaseMs: 0, backoffCapMs: 0 },
    provider: { url: "http://mailroom.test", apiKey: "test-key", receiptSecret: RECEIPT_SECRET, lookupTimeoutMs: 100 },
    logger: false,
  };
  return {
    ...base,
    ...overrides,
    database: { ...base.database, ...overrides.database },
    worker: { ...base.worker, ...overrides.worker },
    rateLimits: {
      email: { ...base.rateLimits.email, ...overrides.rateLimits?.email },
      push: { ...base.rateLimits.push, ...overrides.rateLimits?.push },
      sms: { ...base.rateLimits.sms, ...overrides.rateLimits?.sms },
    },
    adaptive: { ...base.adaptive, ...overrides.adaptive },
    maintenance: { ...base.maintenance, ...overrides.maintenance },
    breaker: { ...base.breaker, ...overrides.breaker },
    webhook: { ...base.webhook, ...overrides.webhook },
    provider: { ...base.provider, ...overrides.provider },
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
    reset: async () => void (await pool.query("TRUNCATE notifications, suppressions, maintenance_tasks, rate_limits, circuit_breakers CASCADE")),
    drop: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/** A person reachable on every channel. */
export const maya = { user_id: 1, email: "maya@example.com", name: "Maya", phone: "+15551230001", push_token: "device-token-maya" };

export function newNotification(overrides: Partial<NewNotification> = {}): NewNotification {
  return {
    reference: "42",
    recipient: { user_id: 1, email: "maya@example.com", name: "Maya" },
    template: "participant_joined",
    data: { participant_name: "Sam", event_title: "Sunday basketball" },
    ...overrides,
  };
}

/** A store on the test database, composing content the way the real service does. */
export const newStore = (db: TestDatabase) => new NotificationStore(db.pool, compose);

/** The delivery a notification currently has on `channel`. Throws if there is none. */
export function deliveryOn(notification: NotificationDetails | null, channel: Channel = "email"): Delivery {
  const delivery = notification?.deliveries.find((candidate) => candidate.channel === channel);
  if (!delivery) throw new Error(`No ${channel} delivery on notification ${notification?.id}`);
  return delivery;
}

export const requestBody = {
  to: { user_id: 1, email: "maya@example.com", name: "Maya" },
  template: "participant_joined",
  data: { participant_name: "Sam", event_title: "Sunday basketball", event_id: 3 },
  reference: "42",
};

/** What the next call to `send` does. Anything not scripted is accepted. */
export type SendOutcome =
  | "accept"
  /** 503: nothing accepted. */
  | "refuse"
  /** 422: never will be accepted. */
  | "reject"
  /** Accepted, but the caller only sees a timeout. */
  | "ghost"
  /** The caller sees a timeout and nothing was accepted. */
  | "lost"
  | { rateLimited: number };

interface FakeMessage extends ProviderMessage {
  channel: Channel;
  reference: string;
  to: string;
  subject: string | null;
  body: string;
}

/**
 * A scriptable stand-in for the e-mail provider: no network, no clock, no dice.
 * Messages stay `accepted` until a test calls `settle`.
 */
export class FakeProvider implements Provider {
  /** Outcomes for the next sends, in order. */
  script: SendOutcome[] = [];
  /** When false, `search` finds nothing - the provider's index has not caught up yet. */
  searchable = true;
  /** When true, lookups fail as if the provider were unreachable. */
  lookupsFail = false;
  /** How long every send takes. Zero by default; raise it when a test needs sends to overlap. */
  latencyMs = 0;
  readonly messages: FakeMessage[] = [];
  sends = 0;
  lookups = 0;

  async send(email: OutboundMessage): Promise<{ id: string }> {
    this.sends += 1;
    const outcome = this.script.shift() ?? "accept";
    if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));

    if (outcome === "refuse") throw new ProviderError("temporary", "provider answered 503");
    if (outcome === "reject") throw new ProviderError("permanent", "provider rejected the message: invalid_recipient", { badAddress: true });
    if (outcome === "lost") throw new ProviderError("unknown", "provider timeout");
    if (typeof outcome === "object") throw new ProviderError("rate_limited", "provider says we are sending too fast", { retryAfterMs: outcome.rateLimited });

    const message: FakeMessage = {
      id: `msg_${this.messages.length + 1}`,
      status: "accepted",
      bounceReason: null,
      hardBounce: false,
      settledAt: null,
      channel: email.channel,
      reference: email.reference,
      to: email.to,
      subject: email.subject,
      body: email.body,
    };
    this.messages.push(message);
    if (outcome === "ghost") throw new ProviderError("unknown", "provider timeout");
    return { id: message.id };
  }

  async get(id: string): Promise<ProviderMessage | null> {
    this.lookup();
    return this.messages.find((message) => message.id === id) ?? null;
  }

  async search(reference: string): Promise<ProviderMessage[]> {
    this.lookup();
    return this.searchable ? this.messages.filter((message) => message.reference === reference) : [];
  }

  /** Marks a message delivered or bounced, as the provider would some time after accepting it. Bounces are hard unless `soft`. */
  settle(id: string, status: "delivered" | "bounced" = "delivered", options: { soft?: boolean } = {}): FakeMessage {
    const message = this.messages.find((candidate) => candidate.id === id);
    if (!message) throw new Error(`No such message: ${id}`);
    message.status = status;
    message.bounceReason = status === "bounced" ? (options.soft ? "mailbox is full" : "mailbox does not exist") : null;
    message.hardBounce = status === "bounced" && !options.soft;
    message.settledAt = "2026-01-01T10:00:00.000Z";
    return message;
  }

  private lookup(): void {
    this.lookups += 1;
    if (this.lookupsFail) throw new ProviderError("temporary", "provider lookup failed: unreachable");
  }
}

export type TestNotifier = Notifier & { provider: FakeProvider };

/**
 * A notifier whose background loops are NOT running: tests call `worker.tick()` /
 * `dispatcher.tick()` themselves. Pass the same `provider` and a different
 * `instance` to stand up a second instance on the same database.
 */
export function testNotifier(db: TestDatabase, config: DeepPartial<Config> = {}, overrides: NotifierOverrides & { provider?: FakeProvider } = {}): TestNotifier {
  const provider = overrides.provider ?? new FakeProvider();
  return { ...buildNotifier(testConfig(config), db.pool, { ...overrides, provider }), provider };
}

/** Runs the worker until nothing is due (to escalate, send or verify) and nothing is in flight. Returns how many things it picked up. */
export async function drain(notifier: Notifier, maxRounds = 20): Promise<number> {
  let claimed = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    await notifier.worker.idle();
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
