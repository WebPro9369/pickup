import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { CHANNELS, addressFor, isChannel, type Channel } from "./channels.ts";
import { SharedCircuitBreaker } from "./circuitBreaker.ts";
import type { Config } from "./config.ts";
import { RequestLogController } from "./logging.ts";
import { MailroomClient, type Provider } from "./provider.ts";
import { SharedRateLimiter } from "./rateLimiter.ts";
import { SIGNATURE_HEADER, verify } from "./signature.ts";
import { NotificationStore, summarize, type Recipient } from "./store.ts";
import { compose, render, TemplateError, templateNames } from "./templates.ts";
import { WebhookDispatcher } from "./webhooks.ts";
import { DeliveryWorker } from "./worker.ts";

interface NotificationBody {
  to: Recipient;
  template: string;
  data?: Record<string, unknown>;
  reference?: string;
  /** Channels to try, in order. Defaults to ["email"]. */
  channels?: Channel[];
  /** Start the next channel as well if nothing has been delivered after this long. */
  fallback_after_ms?: number;
  /** Deliveries of different groups take turns in the queue. */
  group?: string;
  /** Hold it for up to `window_ms` and send it together with others for the same recipient and `key`. */
  digest?: { key: string; window_ms: number };
}

const notificationSchema = {
  body: {
    type: "object",
    required: ["to", "template"],
    properties: {
      to: {
        type: "object",
        required: ["user_id"],
        properties: {
          user_id: { type: "integer" },
          email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
          name: { type: "string" },
          phone: { type: "string", pattern: "^\\+[0-9]{7,15}$" },
          push_token: { type: "string", minLength: 8, maxLength: 200 },
        },
      },
      template: { type: "string", minLength: 1 },
      data: { type: "object" },
      reference: { type: "string", minLength: 1, maxLength: 200 },
      channels: { type: "array", items: { type: "string", enum: [...CHANNELS] }, minItems: 1, maxItems: CHANNELS.length, uniqueItems: true },
      fallback_after_ms: { type: "integer", minimum: 0, maximum: 24 * 60 * 60 * 1000 },
      group: { type: "string", minLength: 1, maxLength: 200 },
      digest: {
        type: "object",
        required: ["key", "window_ms"],
        additionalProperties: false,
        properties: { key: { type: "string", minLength: 1, maxLength: 200 }, window_ms: { type: "integer", minimum: 0, maximum: 24 * 60 * 60 * 1000 } },
      },
    },
  },
};

const channelEnum = { type: "string", enum: [...CHANNELS] };
const suppressionSchema = {
  body: {
    type: "object",
    required: ["channel", "address"],
    additionalProperties: false,
    properties: { channel: channelEnum, address: { type: "string", minLength: 1, maxLength: 320 }, reason: { type: "string", maxLength: 500 } },
  },
};
const suppressionQuery = {
  querystring: {
    type: "object",
    properties: { channel: channelEnum, address: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 500 } },
  },
};
const deadLetterQuery = {
  querystring: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 200 },
      template: { type: "string", minLength: 1 },
      // Cursor: the `failed_at` and `id` of the last dead letter on the previous page.
      before_failed_at: { type: "string", format: "date-time" },
      before_id: { type: "string", format: "uuid" },
    },
    dependencies: { before_failed_at: ["before_id"], before_id: ["before_failed_at"] },
  },
};
const replayManySchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: { limit: { type: "integer", minimum: 1, maximum: 500 }, template: { type: "string", minLength: 1 } },
  },
};

const idParams = { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } };

interface ReceiptBody {
  id: string;
  type: "message.delivered" | "message.bounced";
  occurred_at?: string;
  message: { id: string; reference?: string | null; bounce_reason?: string | null; bounce_type?: "hard" | "soft" | null };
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
  limiters: Record<Channel, SharedRateLimiter>;
  breakers: Record<Channel, SharedCircuitBreaker>;
  /** Starts the background loops. Without this, nothing is delivered until `worker.tick()` is called. */
  start(): void;
  /** Stops the loops (letting in-flight sends finish) and closes the HTTP server. Does not close the pool. */
  stop(): Promise<void>;
}

export interface NotifierOverrides {
  provider?: Provider;
  fetch?: typeof fetch;
  random?: () => number;
}

// Rows in rate_limits / circuit_breakers that every instance shares: one of each per channel.
const sharedName = (channel: Channel) => `provider:${channel}`;
const perChannel = <T>(make: (channel: Channel) => T) => Object.fromEntries(CHANNELS.map((channel) => [channel, make(channel)])) as Record<Channel, T>;

// Endpoints that authenticate some other way than the internal bearer token.
const OPEN_ROUTES = new Set(["/health", "/provider/receipts"]);

export function buildNotifier(config: Config, pool: pg.Pool, overrides: NotifierOverrides = {}): Notifier {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const store = new NotificationStore(pool, compose, {
    log: { info: (message) => app.log.info(message), error: (message) => app.log.error(message) },
    trace: config.traceStore,
  });
  const provider = overrides.provider ?? new MailroomClient(config.provider);
  const limiters = perChannel((channel) => new SharedRateLimiter(pool, sharedName(channel), config.rateLimits[channel]));
  const breakers = perChannel(
    (channel) =>
      new SharedCircuitBreaker(pool, sharedName(channel), config.breaker, (state, previous) => {
        const explanation = {
          open: `all instances pause ${channel} sending for ${config.breaker.cooldownMs}ms`,
          half_open: "this instance sends one trial",
          closed: "back to normal",
        }[state];
        app.log.warn({ channel, state, previous }, `${channel} circuit breaker ${previous} -> ${state}: ${explanation}`);

        // One successful trial says the provider is back, not that it is ready for full
        // speed. Restart the rate low; the workers' tuning raises it as it proves healthy.
        if (state === "closed" && config.adaptive.enabled) {
          void limiters[channel]
            .slowStart(config.adaptive.slowStartFraction, config.instance, "slow start after the circuit breaker closed")
            .then((change) => {
              if (change) app.log.warn({ channel, ...change }, `${channel} rate restarts at ${change.rate.toFixed(2)}/s (was ${change.previous.toFixed(2)}/s): ${change.reason}`);
            })
            .catch((error: unknown) => app.log.error({ channel, err: error }, `could not slow-start ${channel}: ${(error as Error).message}`));
        }
      })
  );
  const dispatcher = new WebhookDispatcher({ config: config.webhook, store, log: app.log, fetch: overrides.fetch, random: overrides.random });
  const worker = new DeliveryWorker({
    id: config.instance,
    config: config.worker,
    adaptive: config.adaptive,
    maintenance: config.maintenance,
    store,
    provider,
    limiters,
    breakers,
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
  //   202 - stored, and the first channel of its plan is queued - or, with `digest`,
  //         stored and held until its window closes
  //   422 - unknown template or missing template data, or the recipient has no
  //         address for any of the requested channels; nothing was stored
  app.post<{ Body: NotificationBody }>("/notifications", { schema: notificationSchema }, async (request, reply) => {
    const { to, template, data = {}, reference, channels = ["email"], fallback_after_ms: fallbackAfterMs, group } = request.body;
    const digest = request.body.digest ? { key: request.body.digest.key, windowMs: request.body.digest.window_ms } : null;

    try {
      render(template, { recipient_name: to.name, ...data });
    } catch (error) {
      if (error instanceof TemplateError) {
        app.log.warn({ template, userId: to.user_id, reason: error.message }, `422 not queued for user ${to.user_id}: ${error.message}`);
        return reply.code(422).send({ error: "invalid_template", message: error.message });
      }
      throw error;
    }

    if (!channels.some((channel) => addressFor(to, channel))) {
      const message = `The recipient has no address for ${channels.join(", ")}`;
      app.log.warn({ template, userId: to.user_id, channels }, `422 not queued for user ${to.user_id}: ${message}`);
      return reply.code(422).send({ error: "unreachable_recipient", message });
    }

    const notification = await store.enqueue({ reference, recipient: to, template, data, channels, fallbackAfterMs, group, digest });
    worker.nudge();
    // An address that is already suppressed can settle the whole plan on the spot.
    if (notification.status === "failed") dispatcher.nudge();
    app.log.info(
      { id: notification.id, template, userId: to.user_id, channels, group, reference },
      notification.status === "held"
        ? `holding "${template}" for user ${to.user_id} for up to ${digest!.windowMs}ms, to digest with others for "${digest!.key}"`
        : `queued "${template}" for user ${to.user_id} via ${channels.join(" -> ")}`
    );

    return reply.code(202).send({ id: notification.id, status: notification.status, channels, held_until: notification.release_at?.toISOString() ?? null });
  });

  app.get<{ Params: { id: string } }>("/notifications/:id", { schema: idParams }, async (request, reply) => {
    const notification = await store.find(request.params.id);
    if (!notification) return reply.code(404).send({ error: "not_found" });

    return summarize(notification);
  });

  // Queue depth and the state of the things that throttle it. The breakers and
  // rate limits are shared, so every instance reports the same values for them.
  // The `lanes` are this instance's own view: what it has measured on each channel
  // lately and the in-flight limit it has set itself.
  app.get("/stats", async () => {
    const throttles = await Promise.all(
      CHANNELS.map(async (channel) => {
        const rate = await limiters[channel].state();
        return [
          channel,
          {
            breaker: await breakers[channel].snapshot(),
            rate_limit: {
              // perSecond is what applies right now; ceiling is the configured maximum it is tuned beneath.
              perSecond: rate.rate,
              ceiling: rate.ceiling,
              burst: config.rateLimits[channel].burst,
              available: await limiters[channel].available(),
              adjusted_at: rate.adjustedAt?.toISOString() ?? null,
              adjusted_by: rate.adjustedBy,
              adjustment: rate.adjustment,
            },
          },
        ];
      })
    );
    return {
      instance: config.instance,
      queue: await store.stats(),
      worker: { in_flight: worker.active, concurrency: config.worker.concurrency, adaptive: config.adaptive.enabled },
      lanes: worker.laneStats(),
      throttles: Object.fromEntries(throttles),
    };
  });

  // --- For operators ---------------------------------------------------------

  // Addresses nothing is sent to any more: hard bounces and addresses the provider
  // rejected are added automatically; this is how to see, add and lift them.
  app.get<{ Querystring: { channel?: Channel; limit?: number } }>("/suppressions", { schema: suppressionQuery }, async (request) => {
    const suppressions = await store.listSuppressions(request.query);
    return { count: suppressions.length, suppressions };
  });

  app.put<{ Body: { channel: Channel; address: string; reason?: string } }>("/suppressions", { schema: suppressionSchema }, async (request, reply) => {
    const { channel, address, reason = "added by an operator" } = request.body;
    const added = await store.addSuppression(channel, address, reason);
    app.log.warn({ channel, address }, added ? `suppressed ${channel} ${address}: ${reason}` : `${channel} ${address} was already suppressed`);
    return reply.code(added ? 201 : 200).send({ channel, address, added });
  });

  // DELETE /suppressions?channel=email&address=maya@example.com
  app.delete<{ Querystring: { channel?: Channel; address?: string } }>("/suppressions", { schema: suppressionQuery }, async (request, reply) => {
    const { channel, address } = request.query;
    if (!isChannel(channel) || !address) return reply.code(400).send({ error: "bad_request", message: "channel and address are required" });

    if (!(await store.removeSuppression(channel, address))) return reply.code(404).send({ error: "not_found" });
    app.log.warn({ channel, address }, `lifted the suppression on ${channel} ${address}`);
    return reply.code(204).send();
  });

  // Dead letters: notifications no channel could deliver. Newest failure first;
  // pass the last one's failed_at and id as before_failed_at / before_id for the next page.
  app.get<{ Querystring: { limit?: number; template?: string; before_failed_at?: string; before_id?: string } }>(
    "/dead-letters",
    { schema: deadLetterQuery },
    async (request) => {
      const { limit = 50, template, before_failed_at: failedAt, before_id: id } = request.query;
      const before = failedAt && id ? { failedAt: new Date(failedAt), id } : undefined;
      const page = await store.listDeadLetters({ limit, template, before });
      const last = page.at(-1);
      return {
        count: page.length,
        dead_letters: page.map(summarize),
        // Present when there may be more.
        next: page.length === limit && last ? { before_failed_at: last.failed_at!.toISOString(), before_id: last.id } : null,
      };
    }
  );

  // Gives one dead letter another go: a fresh run of its whole plan.
  app.post<{ Params: { id: string } }>("/dead-letters/:id/replay", { schema: idParams }, async (request, reply) => {
    const replayed = await store.replay(request.params.id);
    if (!replayed) return reply.code(409).send({ error: "not_a_dead_letter", message: "Only failed notifications can be replayed." });

    worker.nudge();
    dispatcher.nudge();
    app.log.warn({ id: replayed.id, run: replayed.run }, `replaying dead letter ${replayed.id} (run ${replayed.run})`);
    return reply.code(202).send(summarize(replayed));
  });

  // Replays many at once, oldest failure first - after an outage, say.
  app.post<{ Body?: { limit?: number; template?: string } }>("/dead-letters/replay", { schema: replayManySchema }, async (request, reply) => {
    const { limit = 100, template } = request.body ?? {};
    const replayed = await store.replayMany({ limit, template });

    if (replayed.length > 0) {
      worker.nudge();
      dispatcher.nudge();
    }
    app.log.warn({ count: replayed.length, template }, `replaying ${replayed.length} dead letter(s)${template ? ` of "${template}"` : ""}`);
    return reply.code(202).send({ count: replayed.length, replayed });
  });

  // --- For the provider --------------------------------------------------------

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
      hard: message.bounce_type === "hard",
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
    limiters,
    breakers,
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
