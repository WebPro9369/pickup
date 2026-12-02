import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { sign, SIGNATURE_HEADER } from "../src/signature.ts";
import { authorized, createTestDatabase, drain, fakeFetch, RECEIPT_SECRET, requestBody, testNotifier, type TestDatabase, type TestNotifier } from "./helpers.ts";

let db: TestDatabase;
let notifier: TestNotifier;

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

/** Posts a delivery receipt the way the provider does: raw JSON, signed. */
function postReceipt(receipt: unknown, secret = RECEIPT_SECRET) {
  const body = JSON.stringify(receipt);
  return notifier.app.inject({
    method: "POST",
    url: "/provider/receipts",
    headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(body, secret) },
    payload: body,
  });
}
const receipt = (messageId: string, type = "message.delivered", extra: Record<string, unknown> = {}) => ({
  id: `rcpt_${Math.random()}`,
  type,
  occurred_at: "2026-01-01T10:00:00.000Z",
  message: { id: messageId, status: type.split(".")[1], bounce_reason: null, ...extra },
});

// --- Intake ------------------------------------------------------------------

test("accepts a notification and answers 202 before anything is sent", async () => {
  const response = await post(requestBody);

  assert.equal(response.statusCode, 202);
  assert.equal(response.json().status, "queued");
  assert.match(response.json().id, /^[0-9a-f-]{36}$/);
  assert.equal(notifier.provider.sends, 0, "delivery happens in the background");

  const stored = await notifier.store.find(response.json().id);
  assert.deepEqual([stored?.subject, stored?.reference], ["Sam joined Sunday basketball", "42"]);
});

test("the status endpoint follows a notification from queued to delivered", async () => {
  const { id } = (await post(requestBody)).json();
  assert.equal((await get(`/notifications/${id}`)).json().status, "queued");

  await drain(notifier);
  const sent = (await get(`/notifications/${id}`)).json();
  assert.deepEqual([sent.status, sent.attempts, sent.reference], ["sent", 1, "42"]);
  assert.ok(sent.sent_at);

  await postReceipt(receipt("msg_1"));
  const delivered = (await get(`/notifications/${id}`)).json();
  assert.deepEqual([delivered.status, delivered.delivered_at], ["delivered", "2026-01-01T10:00:00.000Z"]);
});

test("unknown notifications are 404 and malformed ids are 400", async () => {
  assert.equal((await get("/notifications/00000000-0000-4000-8000-000000000000")).statusCode, 404);
  assert.equal((await get("/notifications/nope")).statusCode, 400);
});

test("requires the internal token", async () => {
  assert.equal((await post(requestBody, {})).statusCode, 401);
  assert.equal((await post(requestBody, { authorization: "Bearer nope" })).statusCode, 401);
  assert.equal((await notifier.app.inject({ url: "/stats" })).statusCode, 401);
  assert.equal((await notifier.store.stats()).queued, 0);
});

test("rejects malformed requests with 400", async () => {
  assert.equal((await post({ template: "participant_joined" })).statusCode, 400);
  assert.equal((await post({ ...requestBody, to: { user_id: 1, email: "not-an-email" } })).statusCode, 400);
  const garbage = await notifier.app.inject({ method: "POST", url: "/notifications", headers: { ...authorized, "content-type": "application/json" }, payload: "{not json" });
  assert.equal(garbage.statusCode, 400);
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

test("stats expose the queue and the shared breaker and rate limit", async () => {
  await post(requestBody);

  const stats = (await get("/stats")).json();

  assert.equal(stats.instance, "notifier-test");
  assert.equal(stats.queue.queued, 1);
  assert.deepEqual(stats.breaker, { state: "closed", failures: 0, retryInMs: 0 });
  assert.equal(stats.worker.in_flight, 0);
  assert.equal(stats.rate_limit.available, 10_000);
});

test("health needs no token and checks the database", async () => {
  const response = await notifier.app.inject({ url: "/health" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ok");
});

// --- Receipts from the provider ----------------------------------------------

test("a delivery receipt settles the notification and queues a webhook for Rails", async () => {
  const { id } = (await post(requestBody)).json();
  await drain(notifier);

  const response = await postReceipt(receipt("msg_1"));

  assert.equal(response.statusCode, 204);
  assert.equal((await notifier.store.find(id))?.status, "delivered");
  const { rows } = await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at");
  assert.deepEqual(rows.map((row) => row.type), ["notification.sent", "notification.delivered"]);
});

test("a bounce receipt records the reason", async () => {
  const { id } = (await post(requestBody)).json();
  await drain(notifier);

  await postReceipt(receipt("msg_1", "message.bounced", { bounce_reason: "mailbox does not exist" }));

  const stored = await notifier.store.find(id);
  assert.deepEqual([stored?.status, stored?.last_error], ["bounced", "mailbox does not exist"]);
});

test("duplicate and contradictory receipts are acknowledged and change nothing", async () => {
  const { id } = (await post(requestBody)).json();
  await drain(notifier);
  await postReceipt(receipt("msg_1"));

  assert.equal((await postReceipt(receipt("msg_1"))).statusCode, 204);
  assert.equal((await postReceipt(receipt("msg_1", "message.bounced"))).statusCode, 204);

  assert.equal((await notifier.store.find(id))?.status, "delivered");
  assert.equal((await db.pool.query("SELECT count(*) FROM webhook_events")).rows[0].count, "2");
});

test("a receipt for a send we never heard back from is matched by reference", async () => {
  notifier.provider.script = ["ghost"];
  notifier.provider.searchable = false; // so the lookup cannot resolve it first
  const { id } = (await post(requestBody)).json();
  await notifier.worker.tick();
  await notifier.worker.idle();
  assert.equal((await notifier.store.find(id))?.status, "verifying");

  await postReceipt(receipt("msg_1", "message.delivered", { reference: id }));

  const stored = await notifier.store.find(id);
  assert.deepEqual([stored?.status, stored?.provider_message_id], ["delivered", "msg_1"]);
});

test("receipts for messages that are not ours are acknowledged, so the provider stops retrying", async () => {
  assert.equal((await postReceipt(receipt("msg_someone_elses"))).statusCode, 204);
});

test("receipts need a valid signature over the exact body; the bearer token is not enough", async () => {
  const { id } = (await post(requestBody)).json();
  await drain(notifier);

  assert.equal((await postReceipt(receipt("msg_1"), "not-the-secret")).statusCode, 401);
  const unsigned = await notifier.app.inject({ method: "POST", url: "/provider/receipts", headers: authorized, payload: receipt("msg_1") });
  assert.equal(unsigned.statusCode, 401);
  assert.equal((await postReceipt({ id: "rcpt_1", type: "message.exploded", message: { id: "msg_1" } })).statusCode, 400);

  assert.equal((await notifier.store.find(id))?.status, "sent");
});
