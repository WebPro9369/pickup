import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import type { Notifier } from "../src/app.ts";
import { authorized, createTestDatabase, drain, fakeFetch, requestBody, testNotifier, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;
let notifier: Notifier;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(async () => {
  await db.reset();
  notifier = testNotifier(db, {}, { fetch: fakeFetch(200).fetch });
});
afterEach(() => notifier.app.close());
after(() => db.drop());

const post = (payload: unknown, headers: Record<string, string> = authorized) =>
  notifier.app.inject({ method: "POST", url: "/notifications", headers, payload: payload as object });
const get = (url: string) => notifier.app.inject({ url, headers: authorized });

test("accepts a notification and answers 202 before anything is sent", async () => {
  const response = await post(requestBody);

  assert.equal(response.statusCode, 202);
  assert.equal(response.json().status, "queued");
  assert.match(response.json().id, /^[0-9a-f-]{36}$/);
  assert.equal(notifier.provider.outbox().length, 0, "delivery happens in the background");

  const stored = await notifier.store.find(response.json().id);
  assert.equal(stored?.subject, "Sam joined Sunday basketball");
  assert.equal(stored?.reference, "42");
});

test("the status endpoint follows a notification through delivery", async () => {
  const { id } = (await post(requestBody)).json();
  assert.equal((await get(`/notifications/${id}`)).json().status, "queued");

  await drain(notifier);

  const status = (await get(`/notifications/${id}`)).json();
  assert.equal(status.status, "sent");
  assert.equal(status.attempts, 1);
  assert.equal(status.reference, "42");
  assert.ok(status.sent_at);
  assert.equal(notifier.provider.outbox()[0]?.to, "maya@example.com");
});

test("unknown notifications are 404 and malformed ids are 400", async () => {
  assert.equal((await get("/notifications/00000000-0000-4000-8000-000000000000")).statusCode, 404);
  assert.equal((await get("/notifications/nope")).statusCode, 400);
});

test("requires the internal token", async () => {
  assert.equal((await post(requestBody, {})).statusCode, 401);
  assert.equal((await post(requestBody, { authorization: "Bearer nope" })).statusCode, 401);
  assert.equal((await notifier.app.inject({ url: "/outbox" })).statusCode, 401);
  assert.equal((await notifier.app.inject({ url: "/stats" })).statusCode, 401);
  assert.equal((await notifier.store.stats()).queued, 0);
});

test("rejects malformed requests with 400", async () => {
  assert.equal((await post({ template: "participant_joined" })).statusCode, 400);
  assert.equal((await post({ ...requestBody, to: { user_id: 1, email: "not-an-email" } })).statusCode, 400);
});

test("rejects unknown templates and missing data with 422, queueing nothing", async () => {
  const unknown = await post({ ...requestBody, template: "free_bitcoin" });
  assert.equal(unknown.statusCode, 422);
  assert.equal(unknown.json().error, "invalid_template");

  assert.equal((await post({ ...requestBody, data: {} })).statusCode, 422);
  assert.equal((await notifier.store.stats()).queued, 0);
});

// Documents a known limitation rather than a feature: see "Known limitations" in the README.
test("KNOWN LIMITATION: the same request posted twice is queued twice", async () => {
  const first = (await post(requestBody)).json();
  const second = (await post(requestBody)).json();

  assert.notEqual(first.id, second.id);
  assert.equal((await notifier.store.stats()).queued, 2);
});

test("stats expose the queue, the breaker and the rate limit", async () => {
  await post(requestBody);

  const stats = (await get("/stats")).json();

  assert.equal(stats.queue.queued, 1);
  assert.equal(stats.breaker.state, "closed");
  assert.equal(stats.worker.in_flight, 0);
  assert.equal(typeof stats.rate_limit.available, "number");
});

test("the outbox lists delivered e-mails newest first and can be cleared", async () => {
  await post(requestBody);
  await drain(notifier);
  await post({ ...requestBody, template: "participant_left" });
  await drain(notifier);

  const outbox = (await get("/outbox")).json();
  assert.equal(outbox.count, 2);
  assert.equal(outbox.emails[0].subject, "Sam left Sunday basketball");

  assert.equal((await notifier.app.inject({ method: "DELETE", url: "/outbox", headers: authorized })).statusCode, 204);
  assert.equal(notifier.provider.outbox().length, 0);
});

test("chaos can be inspected and changed at runtime", async () => {
  const updated = await notifier.app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 1 } });
  assert.equal(updated.statusCode, 200);
  assert.equal((await get("/chaos")).json().failureRate, 1);

  const { id } = (await post(requestBody)).json();
  await drain(notifier);
  assert.equal((await get(`/notifications/${id}`)).json().status, "failed");

  const invalid = await notifier.app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 7 } });
  assert.equal(invalid.statusCode, 400);
});

test("health needs no token and checks the database", async () => {
  const response = await notifier.app.inject({ url: "/health" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ok");
});
