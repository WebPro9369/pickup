import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { SharedCircuitBreaker } from "./circuitBreaker.ts";
import type { Config } from "./config.ts";
import { RequestLogController } from "./logging.ts";
import { MailroomClient, type EmailProvider } from "./provider.ts";
import { SharedRateLimiter } from "./rateLimiter.ts";
import { SIGNATURE_HEADER, verify } from "./signature.ts";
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

interface ReceiptBody {
  id: string;
  type: "message.delivered" | "message.bounced";
  occurred_at?: string;
  message: { id: string; reference?: string | null; bounce_reason?: string | null };
}

const receiptSchema = {
  body: {
    type: "object",
    required: ["id", "type", "message"],
    properties: {
      id: { type: "string" },
      type: { type: "string", enum: ["message.delivered", "message.bounced"] },
      occurred_at: { type: "string" },
      message: { type: "object", required: ["id"], properties: { id: { type: "string" }, reference: { type: ["string", "null"] } } },
    },
  },
};

declare module "fastify" {
  interface FastifyRequest {
    /** The request body exactly as received. Signatures are computed over this, not over re-serialised JSON. */
    rawBody?: string;
  }
}

/** Everything that makes up a running notifier. Tests drive the worker and dispatcher by hand. */
export interface Notifier {
  app: FastifyInstance;
  store: NotificationStore;
  worker: DeliveryWorker;
  dispatcher: WebhookDispatcher;
  limiter: SharedRateLimiter;
  breaker: SharedCircuitBreaker;
  /** Starts the background loops. Without this, nothing is delivered until `worker.tick()` is called. */
  start(): void;
  /** Stops the loops (letting in-flight sends finish) and closes the HTTP server. Does not close the pool. */
  stop(): Promise<void>;
}

export interface NotifierOverrides {
  provider?: EmailProvider;
  fetch?: typeof fetch;
  random?: () => number;
}

// Names of the rows in rate_limits / circuit_breakers that every instance shares.
const PROVIDER = "email-provider";

// Endpoints that authenticate some other way than the internal bearer token.
const OPEN_ROUTES = new Set(["/health", "/provider/receipts"]);

export function buildNotifier(config: Config, pool: pg.Pool, overrides: NotifierOverrides = {}): Notifier {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const store = new NotificationStore(pool);
  const provider = overrides.provider ?? new MailroomClient(config.provider);
  const limiter = new SharedRateLimiter(pool, PROVIDER, config.rateLimit);
  const breaker = new SharedCircuitBreaker(pool, PROVIDER, config.breaker, (state, previous) => {
    const explanation = {
      open: `all instances pause sending for ${config.breaker.cooldownMs}ms`,
      half_open: "this instance sends one trial",
      closed: "back to normal",
    }[state];
    app.log.warn({ state, previous }, `circuit breaker ${previous} -> ${state}: ${explanation}`);
  });
  const dispatcher = new WebhookDispatcher({ config: config.webhook, store, log: app.log, fetch: overrides.fetch, random: overrides.random });
  const worker = new DeliveryWorker({
    id: config.instance,
    config: config.worker,
    store,
    provider,
    limiter,
    breaker,
    log: app.log,
    onEvent: () => dispatcher.nudge(),
    random: overrides.random,
  });

  // Keep the exact bytes of JSON bodies: webhook signatures are over those.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    request.rawBody = body as string;
    try {
      done(null, body === "" ? undefined : JSON.parse(body as string));
    } catch (error) {
      (error as Error & { statusCode?: number }).statusCode = 400;
      done(error as Error);
    }
  });

  app.get("/health", async (_request, reply) => {
    try {
      await store.ping();
      return { status: "ok", instance: config.instance, templates: templateNames() };
    } catch (error) {
      return reply.code(503).send({ status: "unavailable", reason: (error as Error).message });
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    if (OPEN_ROUTES.has(request.url.split("?")[0]!)) return;

    const presented = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const expected = Buffer.from(config.internalToken);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      app.log.warn({ url: request.url }, "refused: wrong or missing internal token");
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  // --- For Rails -------------------------------------------------------------

  // Accepts a notification for delivery. The answer says it was stored, not that it was sent:
  // delivery happens in the background and each step is reported by webhook (and GET below).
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

  // Queue depth and the state of the things that throttle it. The breaker and
  // rate limit are shared, so every instance reports the same values for them.
  app.get("/stats", async () => ({
    instance: config.instance,
    queue: await store.stats(),
    worker: { in_flight: worker.active, concurrency: config.worker.concurrency },
    breaker: await breaker.snapshot(),
    rate_limit: { ...config.rateLimit, available: await limiter.available() },
  }));

  // --- For the e-mail provider -------------------------------------------------

  // Delivery receipts: "that message was delivered" / "it bounced". They arrive
  // late, out of order, sometimes twice and sometimes never, at whichever
  // instance the provider happens to reach. Authenticated by signature.
  app.post<{ Body: ReceiptBody }>("/provider/receipts", { schema: receiptSchema }, async (request, reply) => {
    const signature = request.headers[SIGNATURE_HEADER];
    if (!verify(typeof signature === "string" ? signature : undefined, request.rawBody ?? "", config.provider.receiptSecret)) {
      app.log.warn("receipt refused: bad or missing signature");
      return reply.code(401).send({ error: "unauthorized" });
    }

    const { type, message, occurred_at: occurredAt } = request.body;
    const status = type === "message.bounced" ? "bounced" : "delivered";
    const result = await store.applyOutcome({
      status,
      providerMessageId: message.id,
      reference: message.reference,
      occurredAt: occurredAt ? new Date(occurredAt) : undefined,
      reason: message.bounce_reason,
    });

    if (result === "applied") {
      dispatcher.nudge();
      app.log.info({ providerMessageId: message.id, reference: message.reference }, `receipt: ${message.id} ${status}`);
    } else {
      // A duplicate, or a message that is not ours. Either way there is nothing to retry.
      app.log.debug({ providerMessageId: message.id, result }, `receipt for ${message.id} ignored: ${result}`);
    }
    return reply.code(204).send();
  });

  return {
    app,
    store,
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
