import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { FakeEmailProvider } from "../src/provider.ts";

const config: Config = {
  port: 0,
  internalToken: "test-internal-token",
  providerTimeoutMs: 50,
  chaos: { failureRate: 0, ghostRate: 0, minLatencyMs: 0, maxLatencyMs: 0 },
  logger: false,
};
const authorized = { authorization: `Bearer ${config.internalToken}` };

const notification = {
  to: { user_id: 1, email: "maya@example.com", name: "Maya" },
  template: "participant_joined",
  data: { participant_name: "Sam", event_title: "Sunday basketball", event_id: 3 },
};

let app: FastifyInstance;
let provider: FakeEmailProvider;

beforeEach(() => {
  provider = new FakeEmailProvider({ ...config.chaos });
  app = buildApp(config, provider);
});
afterEach(() => app.close());

const post = (payload: unknown, headers: Record<string, string> = authorized) =>
  app.inject({ method: "POST", url: "/notifications", headers, payload: payload as object });

test("sends the rendered e-mail and answers 202", async () => {
  const response = await post(notification);

  assert.equal(response.statusCode, 202);
  assert.equal(response.json().status, "sent");
  assert.match(response.json().id, /^ntf_/);
  assert.equal(provider.outbox().length, 1);
  assert.equal(provider.outbox()[0]?.to, "maya@example.com");
  assert.equal(provider.outbox()[0]?.subject, "Sam joined Sunday basketball");
});

test("requires the internal token", async () => {
  assert.equal((await post(notification, {})).statusCode, 401);
  assert.equal((await post(notification, { authorization: "Bearer nope" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/outbox" })).statusCode, 401);
  assert.equal(provider.outbox().length, 0);
});

test("rejects malformed requests with 400", async () => {
  assert.equal((await post({ template: "participant_joined" })).statusCode, 400);
  assert.equal((await post({ ...notification, to: { user_id: 1, email: "not-an-email" } })).statusCode, 400);
});

test("rejects unknown templates and missing data with 422", async () => {
  const unknown = await post({ ...notification, template: "free_bitcoin" });
  assert.equal(unknown.statusCode, 422);
  assert.equal(unknown.json().error, "invalid_template");

  assert.equal((await post({ ...notification, data: {} })).statusCode, 422);
  assert.equal(provider.outbox().length, 0);
});

test("answers 502 when the provider refuses, and sends nothing", async () => {
  provider.chaos.failureRate = 1;

  const response = await post(notification);

  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.json(), { error: "provider_unavailable" });
  assert.equal(provider.outbox().length, 0);
});

test("answers 504 when the provider hangs - even though the e-mail went out", async () => {
  provider.chaos.ghostRate = 1;

  const response = await post(notification);

  assert.equal(response.statusCode, 504);
  assert.deepEqual(response.json(), { error: "provider_timeout" });
  assert.equal(provider.outbox().length, 1);
});

test("answers 504 when the provider is slower than the timeout", async () => {
  provider.chaos.minLatencyMs = 500;
  provider.chaos.maxLatencyMs = 500;

  const response = await post(notification);

  assert.equal(response.statusCode, 504);
  assert.equal(provider.outbox().length, 0);
});

test("the outbox lists delivered e-mails newest first and can be cleared", async () => {
  await post(notification);
  await post({ ...notification, template: "participant_left" });

  const outbox = (await app.inject({ url: "/outbox", headers: authorized })).json();
  assert.equal(outbox.count, 2);
  assert.equal(outbox.emails[0].subject, "Sam left Sunday basketball");

  assert.equal((await app.inject({ method: "DELETE", url: "/outbox", headers: authorized })).statusCode, 204);
  assert.equal(provider.outbox().length, 0);
});

test("chaos can be inspected and changed at runtime", async () => {
  const updated = await app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 1 } });

  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().failureRate, 1);
  assert.equal((await app.inject({ url: "/chaos", headers: authorized })).json().failureRate, 1);
  assert.equal((await post(notification)).statusCode, 502);

  const invalid = await app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 7 } });
  assert.equal(invalid.statusCode, 400);
});

test("health needs no token", async () => {
  const response = await app.inject({ url: "/health" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ok");
});
