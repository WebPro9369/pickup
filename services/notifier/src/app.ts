import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { CircuitBreaker } from "./circuitBreaker.ts";
import type { Config } from "./config.ts";
import { RequestLogController } from "./logging.ts";
import { FakeEmailProvider, type Chaos } from "./provider.ts";
import { RateLimiter } from "./rateLimiter.ts";
import { NotificationStore, summarize, type Recipient } from "./store.ts";
import { render, TemplateError, templateNames } from "./templates.ts";
import { WebhookDispatcher } from "./webhooks.ts";
import { DeliveryWorker } from "./worker.ts";

interface NotificationBody {
  to: Recipient;
  template: string;
  data?: Record<string, unknown>;
  reference?: string;
}

const notificationSchema = {
  body: {
    type: "object",
    required: ["to", "template"],
    properties: {
      to: {
        type: "object",
        required: ["user_id", "email"],
        properties: {
          user_id: { type: "integer" },
          email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
          name: { type: "string" },
        },
      },
      template: { type: "string", minLength: 1 },
      data: { type: "object" },
      reference: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
};

const idParams = { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } };

const rate = { type: "number", minimum: 0, maximum: 1 };
const latency = { type: "number", minimum: 0, maximum: 60_000 };
const chaosSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: { failureRate: rate, ghostRate: rate, minLatencyMs: latency, maxLatencyMs: latency },
  },
};

/** Everything that makes up a running notifier. Tests drive the worker and dispatcher by hand. */
export interface Notifier {
  app: FastifyInstance;
  store: NotificationStore;
  provider: FakeEmailProvider;
  worker: DeliveryWorker;
  dispatcher: WebhookDispatcher;
  limiter: RateLimiter;
  breaker: CircuitBreaker;
  /** Starts the background loops. Without this, nothing is delivered until `worker.tick()` is called. */
  start(): void;
  /** Stops the loops (letting in-flight sends finish) and closes the HTTP server. Does not close the pool. */
  stop(): Promise<void>;
}

export interface NotifierOverrides {
  provider?: FakeEmailProvider;
  fetch?: typeof fetch;
  random?: () => number;
}

export function buildNotifier(config: Config, pool: pg.Pool, overrides: NotifierOverrides = {}): Notifier {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const store = new NotificationStore(pool);
  const provider = overrides.provider ?? new FakeEmailProvider({ ...config.chaos });
  const limiter = new RateLimiter(config.rateLimit);
  const breaker = new CircuitBreaker(config.breaker, undefined, (state, previous) => {
    const explanation = {
      open: `pausing sends for ${config.breaker.cooldownMs}ms`,
      half_open: "letting one trial send through",
      closed: "back to normal",
    }[state];
    app.log.warn({ state, previous }, `circuit breaker ${previous} -> ${state}: ${explanation}`);
  });
  const worker = new DeliveryWorker({ config: config.worker, store, provider, limiter, breaker, log: app.log, random: overrides.random });
  const dispatcher = new WebhookDispatcher({ config: config.webhook, store, log: app.log, fetch: overrides.fetch, random: overrides.random });

  app.get("/health", async (_request, reply) => {
    try {
      await store.ping();
      return { status: "ok", templates: templateNames() };
    } catch (error) {
      return reply.code(503).send({ status: "unavailable", reason: (error as Error).message });
    }
  });

  // Everything below is for internal callers only.
  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;

    const presented = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const expected = Buffer.from(config.internalToken);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      app.log.warn({ url: request.url }, "refused: wrong or missing internal token");
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  // Accepts a notification for delivery. The answer says it was stored, not that it was sent:
  // delivery happens in the background and the outcome is reported by webhook (and GET below).
  //   202 - queued
  //   422 - unknown template or missing template data; nothing was queued
  app.post<{ Body: NotificationBody }>("/notifications", { schema: notificationSchema }, async (request, reply) => {
    const { to, template, data = {}, reference } = request.body;

    let email;
    try {
      email = render(template, { recipient_name: to.name, ...data });
    } catch (error) {
      if (error instanceof TemplateError) {
        app.log.warn({ template, to: to.email, reason: error.message }, `422 not queued for ${to.email}: ${error.message}`);
        return reply.code(422).send({ error: "invalid_template", message: error.message });
      }
      throw error;
    }

    const notification = await store.enqueue({ reference, recipient: to, template, data, ...email });
    worker.nudge();
    app.log.info({ id: notification.id, template, to: to.email, reference }, `queued "${template}" to ${to.email}`);

    return reply.code(202).send({ id: notification.id, status: notification.status });
  });

  app.get<{ Params: { id: string } }>("/notifications/:id", { schema: idParams }, async (request, reply) => {
    const notification = await store.find(request.params.id);
    if (!notification) return reply.code(404).send({ error: "not_found" });

    return summarize(notification);
  });

  // Queue depth and the state of the things that throttle it.
  app.get("/stats", async () => ({
    queue: await store.stats(),
    worker: { id: worker.id, in_flight: worker.active, concurrency: config.worker.concurrency },
    breaker: { state: breaker.state, retry_in_ms: Math.round(breaker.retryInMs()) },
    rate_limit: { ...config.rateLimit, available: limiter.available() },
  }));

  // --- Development helpers -------------------------------------------------

  // What actually reached people's inboxes, newest first.
  app.get("/outbox", async () => {
    const emails = [...provider.outbox()].reverse();
    return { count: emails.length, emails };
  });

  app.delete("/outbox", async (_request, reply) => {
    const emptied = provider.outbox().length;
    provider.clearOutbox();
    app.log.info({ emptied }, `outbox cleared (${emptied} e-mail(s) discarded)`);
    return reply.code(204).send();
  });

  // Inspect or change how badly the provider behaves, without a restart.
  app.get("/chaos", async () => provider.chaos);

  app.put<{ Body: Partial<Chaos> }>("/chaos", { schema: chaosSchema }, async (request) => {
    provider.chaos = { ...provider.chaos, ...request.body };
    const { failureRate, ghostRate, minLatencyMs, maxLatencyMs } = provider.chaos;
    app.log.warn(
      provider.chaos,
      `provider behaviour changed: failureRate=${failureRate} ghostRate=${ghostRate} latency=${minLatencyMs}-${maxLatencyMs}ms`
    );
    return provider.chaos;
  });

  return {
    app,
    store,
    provider,
    worker,
    dispatcher,
    limiter,
    breaker,
    start() {
      worker.start();
      dispatcher.start();
    },
    async stop() {
      // Order matters: stop taking requests, finish sends, then flush the webhooks those sends produced.
      await app.close();
      await worker.stop();
      await dispatcher.tick().catch(() => {});
      await dispatcher.stop();
    },
  };
}
