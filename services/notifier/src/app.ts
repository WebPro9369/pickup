import { randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { RequestLogController } from "./logging.ts";
import type { Config } from "./config.ts";
import { FakeEmailProvider, ProviderError, type Chaos } from "./provider.ts";
import { render, TemplateError, templateNames } from "./templates.ts";

interface NotificationBody {
  to: { user_id: number; email: string; name?: string };
  template: string;
  data?: Record<string, unknown>;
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
    },
  },
};

const rate = { type: "number", minimum: 0, maximum: 1 };
const latency = { type: "number", minimum: 0, maximum: 60_000 };
const chaosSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: { failureRate: rate, ghostRate: rate, minLatencyMs: latency, maxLatencyMs: latency },
  },
};

export function buildApp(config: Config, provider: FakeEmailProvider = new FakeEmailProvider({ ...config.chaos })): FastifyInstance {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });

  app.get("/health", async () => ({ status: "ok", templates: templateNames() }));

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

  // Renders the template and hands the e-mail to the provider, waiting for its answer.
  //   202 - the provider accepted the e-mail
  //   422 - unknown template or missing template data
  //   502 - the provider refused; nothing was sent
  //   504 - the provider did not answer in time; the e-mail may or may not have been sent
  app.post<{ Body: NotificationBody }>("/notifications", { schema: notificationSchema }, async (request, reply) => {
    const { to, template, data = {} } = request.body;
    const id = `ntf_${randomUUID()}`;
    const who = { id, template, to: to.email };

    let email;
    try {
      email = { to: to.email, ...render(template, { recipient_name: to.name, ...data }) };
    } catch (error) {
      if (error instanceof TemplateError) {
        app.log.warn({ ...who, reason: error.message }, `422 not rendered for ${to.email}: ${error.message}`);
        return reply.code(422).send({ error: "invalid_template", message: error.message });
      }
      throw error;
    }

    app.log.info(who, `sending "${template}" to ${to.email}`);

    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const timeout = AbortSignal.timeout(config.providerTimeoutMs);
    try {
      const sent = await provider.send(email, timeout);
      app.log.info(
        { ...who, ms: elapsed(), providerMessageId: sent.providerMessageId },
        `202 "${template}" to ${to.email} sent in ${elapsed()}ms`
      );
      return reply.code(202).send({ id, status: "sent" });
    } catch (error) {
      if (timeout.aborted) {
        // The caller cannot tell from this whether the e-mail went out. Neither can we.
        app.log.warn(
          { ...who, ms: elapsed() },
          `504 "${template}" to ${to.email}: provider never answered after ${elapsed()}ms - delivery UNKNOWN`
        );
        return reply.code(504).send({ error: "provider_timeout" });
      }
      if (error instanceof ProviderError) {
        app.log.warn(
          { ...who, ms: elapsed(), reason: error.message },
          `502 "${template}" to ${to.email}: provider refused after ${elapsed()}ms - nothing sent`
        );
        return reply.code(502).send({ error: "provider_unavailable" });
      }
      throw error;
    }
  });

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

  return app;
}
