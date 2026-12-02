import { timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.ts";
import { RequestLogController } from "./logging.ts";
import { CHANNELS, Mailroom, present, toReceipt, type Channel, type Chaos, type NewMessage } from "./mailroom.ts";
import { ReceiptSender } from "./receipts.ts";

const messageSchema = {
  body: {
    type: "object",
    required: ["to", "body"],
    additionalProperties: false,
    properties: {
      channel: { type: "string", enum: [...CHANNELS] },
      to: { type: "string", minLength: 1, maxLength: 320 },
      subject: { type: "string" },
      body: { type: "string", minLength: 1 },
      reference: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
};

const searchSchema = {
  querystring: { type: "object", required: ["reference"], properties: { reference: { type: "string", minLength: 1 } } },
};

const rate = { type: "number", minimum: 0, maximum: 1 };
const duration = { type: "number", minimum: 0, maximum: 600_000 };
const chaosSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      failureRate: rate, ghostRate: rate, rejectRate: rate, bounceRate: rate, duplicateReceiptRate: rate, dropReceiptRate: rate,
      minLatencyMs: duration, maxLatencyMs: duration, minDeliveryMs: duration, maxDeliveryMs: duration, maxLookupLagMs: duration,
    },
  },
};

export interface MailroomApp {
  app: FastifyInstance;
  mailroom: Mailroom;
  receipts: ReceiptSender;
}

export function buildApp(config: Config, overrides: { fetch?: typeof fetch; random?: () => number } = {}): MailroomApp {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const mailroom = new Mailroom({ ...config.chaos }, config.rateLimits, overrides.random);
  const receipts = new ReceiptSender(config.receiptUrls, config.receiptSecret, app.log, overrides.fetch);

  mailroom.onSettled = (message) => {
    app.log.info({ id: message.id, channel: message.channel, to: message.to }, `${message.channel} ${message.status}: "${message.subject || message.body.slice(0, 40)}" to ${message.to}`);

    const roll = mailroom.random();
    if (roll < mailroom.chaos.dropReceiptRate) {
      app.log.warn({ id: message.id }, `receipt for ${message.id} lost on purpose`);
      return;
    }
    receipts.dispatch(toReceipt(message));
    // A duplicate is a second receipt with its own id, exactly as real providers send them.
    if (roll < mailroom.chaos.dropReceiptRate + mailroom.chaos.duplicateReceiptRate) receipts.dispatch(toReceipt(message));
  };

  app.addHook("onClose", async () => mailroom.stop());

  app.get("/health", async () => ({ status: "ok" }));

  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;

    const presented = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const expected = Buffer.from(config.apiKey);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  // --- The API a customer integrates against ---------------------------------

  // Accepts a message (e-mail, push or SMS) for delivery. "Accepted" is not
  // "delivered": the outcome arrives later as a receipt, and can be asked for
  // with the GET endpoints.
  //   202 - accepted
  //   422 - this message will never be accepted (bad recipient); do not retry
  //   429 - over this channel's rate limit; Retry-After says when to try again
  //   503 - temporary trouble; nothing was accepted
  app.post<{ Body: NewMessage }>("/v1/messages", { schema: messageSchema }, async (request, reply) => {
    const { chaos } = mailroom;
    const message = request.body;
    const channel: Channel = message.channel ?? "email";

    const waitMs = mailroom.throttle(channel);
    if (waitMs > 0) {
      return reply
        .code(429)
        .header("Retry-After", Math.ceil(waitMs / 1000))
        .send({ error: "rate_limited", retry_after_ms: waitMs });
    }

    const roll = mailroom.random();
    await sleep(chaos.minLatencyMs + mailroom.random() * Math.max(chaos.maxLatencyMs - chaos.minLatencyMs, 0));

    // A caller that hung up while we were working gets nothing accepted on its behalf.
    if (request.raw.socket.destroyed) return reply;

    if (roll < chaos.failureRate) {
      mailroom.counters.refused += 1;
      return reply.code(503).send({ error: "temporarily_unavailable" });
    }
    if (mailroom.isUndeliverable(channel, message.to) || roll < chaos.failureRate + chaos.rejectRate) {
      mailroom.counters.rejected += 1;
      return reply.code(422).send({ error: "invalid_recipient", message: `${message.to} cannot receive ${channel} messages` });
    }

    const accepted = mailroom.accept(message);

    if (roll < chaos.failureRate + chaos.rejectRate + chaos.ghostRate) {
      // Accepted, but the answer never leaves: hold the connection until the caller gives up.
      mailroom.counters.ghosted += 1;
      app.log.warn({ id: accepted.id }, `accepted ${accepted.id} for ${message.to} but not answering (ghost)`);
      await new Promise<void>((resolve) => request.raw.socket.once("close", () => resolve()));
      return reply;
    }

    return reply.code(202).send({ id: accepted.id, status: accepted.status });
  });

  app.get<{ Params: { id: string } }>("/v1/messages/:id", async (request, reply) => {
    const message = mailroom.get(request.params.id);
    if (!message) return reply.code(404).send({ error: "not_found" });

    return present(message);
  });

  // Search by the caller's own reference. Eventually consistent: a message
  // accepted moments ago may not show up yet.
  app.get<{ Querystring: { reference: string } }>("/v1/messages", { schema: searchSchema }, async (request) => ({
    messages: mailroom.search(request.query.reference).map(present),
  }));

  // --- Development helpers ---------------------------------------------------

  // What actually reached people, newest first: inboxes, lock screens and phones alike.
  // `?channel=sms` narrows it down. (`emails` is the same list under its older name.)
  app.get<{ Querystring: { channel?: Channel } }>(
    "/inbox",
    { schema: { querystring: { type: "object", properties: { channel: { type: "string", enum: [...CHANNELS] } } } } },
    async (request) => {
      const messages = mailroom.inbox(request.query.channel).map((message) => ({ ...present(message), body: message.body }));
      return { count: messages.length, messages, emails: messages };
    }
  );

  app.delete("/inbox", async (_request, reply) => {
    const cleared = mailroom.clear();
    app.log.info({ cleared }, `forgot ${cleared} message(s)`);
    return reply.code(204).send();
  });

  app.get("/chaos", async () => mailroom.chaos);

  app.put<{ Body: Partial<Chaos> }>("/chaos", { schema: chaosSchema }, async (request) => {
    mailroom.chaos = { ...mailroom.chaos, ...request.body };
    app.log.warn(mailroom.chaos, `behaviour changed: ${JSON.stringify(request.body)}`);
    return mailroom.chaos;
  });

  // How the customer has been treating us. `rate_limited` above zero means it sent too fast.
  app.get("/stats", async () => ({ ...mailroom.counters, by_channel: mailroom.byChannel, rate_limits: config.rateLimits }));

  return { app, mailroom, receipts };
}
