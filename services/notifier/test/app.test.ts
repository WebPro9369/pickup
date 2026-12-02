import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { sign, SIGNATURE_HEADER } from "../src/signature.ts";
import { authorized, createTestDatabase, deliveryOn, drain, fakeFetch, maya, RECEIPT_SECRET, requestBody, testNotifier, type TestDatabase, type TestNotifier } from "./helpers.ts";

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
const call = (method: "PUT" | "POST" | "DELETE", url: string, payload?: object) => notifier.app.inject({ method, url, headers: authorized, payload });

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

/**
 * Posts a notification, makes its sends fail, and returns its id once it is a dead letter.
 * "refuse" exhausts the retries; "reject" fails at once and also suppresses the address.
 */
async function deadLetter(payload: object = requestBody, how: "refuse" | "reject" = "refuse"): Promise<string> {
  const { id } = (await post(payload)).json();
  notifier.provider.script = how === "reject" ? ["reject"] : ["refuse", "refuse", "refuse"];
  await drain(notifier);
  return id;
}

// --- Intake ------------------------------------------------------------------

test("accepts a notification and answers 202 before anything is sent", async () => {
  const response = await post(requestBody);

  assert.equal(response.statusCode, 202);
  assert.deepEqual([response.json().status, response.json().channels], ["pending", ["email"]]);
  assert.match(response.json().id, /^[0-9a-f-]{36}$/);
  assert.equal(notifier.provider.sends, 0, "delivery happens in the background");

  const stored = await notifier.store.find(response.json().id);
  assert.deepEqual([deliveryOn(stored).subject, stored?.reference], ["Sam joined Sunday basketball", "42"]);
});

test("accepts a plan of several channels, a fallback time and a group", async () => {
  const response = await post({ ...requestBody, to: maya, channels: ["push", "email"], fallback_after_ms: 90_000, group: "event:3" });

  assert.equal(response.statusCode, 202);
  const stored = (await notifier.store.find(response.json().id))!;
  assert.deepEqual([stored.plan, stored.fallback_after_ms, stored.group_key], [["push", "email"], 90_000, "event:3"]);
  assert.equal(deliveryOn(stored, "push").group_key, "event:3");
});

test("the status endpoint follows a notification from pending to delivered, channel by channel", async () => {
  const { id } = (await post(requestBody)).json();
  const queued = (await get(`/notifications/${id}`)).json();
  assert.deepEqual([queued.status, queued.deliveries.map((d: { status: string }) => d.status)], ["pending", ["queued"]]);

  await drain(notifier);
  const sent = (await get(`/notifications/${id}`)).json();
  assert.deepEqual([sent.status, sent.reference, sent.deliveries[0].status, sent.deliveries[0].attempts], ["pending", "42", "sent", 1]);
  assert.ok(sent.sent_at);

  await postReceipt(receipt("msg_1"));
  const delivered = (await get(`/notifications/${id}`)).json();
  assert.deepEqual([delivered.status, delivered.delivered_via, delivered.delivered_at], ["delivered", "email", "2026-01-01T10:00:00.000Z"]);
});

test("unknown notifications are 404 and malformed ids are 400", async () => {
  assert.equal((await get("/notifications/00000000-0000-4000-8000-000000000000")).statusCode, 404);
  assert.equal((await get("/notifications/nope")).statusCode, 400);
});

test("requires the internal token", async () => {
  assert.equal((await post(requestBody, {})).statusCode, 401);
  assert.equal((await post(requestBody, { authorization: "Bearer nope" })).statusCode, 401);
  for (const url of ["/stats", "/suppressions", "/dead-letters"]) {
    assert.equal((await notifier.app.inject({ url })).statusCode, 401, url);
  }
  assert.equal((await notifier.store.stats()).notifications.pending, 0);
});

test("rejects malformed requests with 400", async () => {
  assert.equal((await post({ template: "participant_joined" })).statusCode, 400);
  assert.equal((await post({ ...requestBody, to: { user_id: 1, email: "not-an-email" } })).statusCode, 400);
  assert.equal((await post({ ...requestBody, to: { ...maya, phone: "555-1234" } })).statusCode, 400);
  assert.equal((await post({ ...requestBody, channels: ["email", "fax"] })).statusCode, 400);
  assert.equal((await post({ ...requestBody, channels: ["email", "email"] })).statusCode, 400);
  assert.equal((await post({ ...requestBody, channels: [] })).statusCode, 400);
  const garbage = await notifier.app.inject({ method: "POST", url: "/notifications", headers: { ...authorized, "content-type": "application/json" }, payload: "{not json" });
  assert.equal(garbage.statusCode, 400);
});

test("rejects unknown templates and missing data with 422, queueing nothing", async () => {
  const unknown = await post({ ...requestBody, template: "free_bitcoin" });
  assert.equal(unknown.statusCode, 422);
  assert.equal(unknown.json().error, "invalid_template");

  assert.equal((await post({ ...requestBody, data: {} })).statusCode, 422);
  assert.equal((await notifier.store.stats()).notifications.pending, 0);
});

test("rejects a recipient who cannot be reached on any requested channel", async () => {
  const response = await post({ ...requestBody, channels: ["push", "sms"] });

  assert.equal(response.statusCode, 422);
  assert.equal(response.json().error, "unreachable_recipient");
  assert.equal((await post({ ...requestBody, channels: ["sms", "email"] })).statusCode, 202, "one reachable channel is enough");
});

test("a notification posted with a digest key is held, and says until when", async () => {
  const response = await post({ ...requestBody, digest: { key: "comments:event:3", window_ms: 60_000 } });

  assert.equal(response.statusCode, 202);
  assert.equal(response.json().status, "held");
  assert.ok(new Date(response.json().held_until).getTime() > Date.now() + 50_000);

  const shown = (await get(`/notifications/${response.json().id}`)).json();
  assert.deepEqual([shown.status, shown.held_until, shown.deliveries], ["held", response.json().held_until, []]);
  assert.equal((await get("/stats")).json().queue.notifications.held, 1);
});

test("digested notifications each report the digest they went out in", async () => {
  const digest = { key: "comments:event:3", window_ms: 0 };
  const first = (await post({ ...requestBody, digest })).json();
  const second = (await post({ ...requestBody, reference: "43", digest })).json();

  await drain(notifier);

  const [a, b] = [(await get(`/notifications/${first.id}`)).json(), (await get(`/notifications/${second.id}`)).json()];
  assert.ok(a.digest_id);
  assert.equal(a.digest_id, b.digest_id);
  assert.deepEqual([a.reference, b.reference, a.deliveries[0].status], ["42", "43", "sent"]);
  assert.equal(notifier.provider.sends, 1);
  assert.equal((await get(`/notifications/${a.digest_id}`)).json().template, "digest");
});

test("digest settings are validated, and the digest template cannot be posted", async () => {
  assert.equal((await post({ ...requestBody, digest: { key: "x" } })).statusCode, 400);
  assert.equal((await post({ ...requestBody, digest: { key: "", window_ms: 1000 } })).statusCode, 400);
  assert.equal((await post({ ...requestBody, digest: { key: "x", window_ms: -1 } })).statusCode, 400);

  const reserved = await post({ ...requestBody, template: "digest", data: { items: [] } });
  assert.deepEqual([reserved.statusCode, reserved.json().error], [422, "invalid_template"]);
});

// Documents a known limitation rather than a feature: see "Known limitations" in the README.
test("KNOWN LIMITATION: the same request posted twice is queued twice", async () => {
  const first = (await post(requestBody)).json();
  const second = (await post(requestBody)).json();

  assert.notEqual(first.id, second.id);
  assert.equal((await notifier.store.stats()).notifications.pending, 2);
});

test("stats expose the queue per channel and each channel's shared breaker and rate limit", async () => {
  await post(requestBody);

  const stats = (await get("/stats")).json();

  assert.equal(stats.instance, "notifier-test");
  assert.deepEqual([stats.queue.notifications.pending, stats.queue.channels.email.due, stats.queue.channels.sms.due], [1, 1, 0]);
  assert.deepEqual(stats.throttles.email.breaker, { state: "closed", failures: 0, retryInMs: 0 });
  assert.equal(stats.throttles.sms.rate_limit.available, 10_000);
  assert.equal(stats.worker.in_flight, 0);
});

test("stats show each channel's current rate against its ceiling, and what this instance has measured", async () => {
  await post(requestBody);
  await drain(notifier);
  await notifier.limiters.email.adjust(0, "notifier-test", () => ({ rate: 2500, reason: "the provider rate limited us 1 time(s)" }));

  const stats = (await get("/stats")).json();

  const rate = stats.throttles.email.rate_limit;
  assert.deepEqual([rate.perSecond, rate.ceiling, rate.adjusted_by, rate.adjustment], [2500, 10_000, "notifier-test", "the provider rate limited us 1 time(s)"]);
  assert.ok(rate.adjusted_at);
  assert.deepEqual([stats.throttles.sms.rate_limit.perSecond, stats.throttles.sms.rate_limit.adjustment], [10_000, null]);
  assert.deepEqual([stats.lanes.email.sends, stats.lanes.email.accepted, stats.lanes.email.in_flight, stats.lanes.email.limit], [1, 1, 0, 4]);
  assert.equal(stats.worker.adaptive, false);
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

test("a bounce receipt records the reason, suppresses the address and starts the fallback", async () => {
  const { id } = (await post({ ...requestBody, to: maya, channels: ["email", "sms"] })).json();
  await drain(notifier);

  await postReceipt(receipt("msg_1", "message.bounced", { bounce_reason: "mailbox does not exist", bounce_type: "hard" }));

  const stored = (await notifier.store.find(id))!;
  assert.deepEqual([deliveryOn(stored).status, deliveryOn(stored).last_error, deliveryOn(stored, "sms").status], ["bounced", "mailbox does not exist", "queued"]);
  assert.equal((await get("/suppressions")).json().suppressions[0].address, "maya@example.com");
});

test("a soft bounce receipt starts the fallback without suppressing the address", async () => {
  const { id } = (await post({ ...requestBody, to: maya, channels: ["email", "sms"] })).json();
  await drain(notifier);

  await postReceipt(receipt("msg_1", "message.bounced", { bounce_reason: "mailbox is full", bounce_type: "soft" }));

  assert.equal(deliveryOn(await notifier.store.find(id), "sms").status, "queued");
  assert.equal((await get("/suppressions")).json().count, 0);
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
  const delivery = deliveryOn(await notifier.store.find(id));
  assert.equal(delivery.status, "verifying");

  await postReceipt(receipt("msg_1", "message.delivered", { reference: delivery.id }));

  const settled = deliveryOn(await notifier.store.find(id));
  assert.deepEqual([settled.status, settled.provider_message_id], ["delivered", "msg_1"]);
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

  assert.equal(deliveryOn(await notifier.store.find(id)).status, "sent");
});

// --- Suppression list ------------------------------------------------------------

test("suppressions can be added, listed and lifted through the API", async () => {
  const added = await call("PUT", "/suppressions", { channel: "email", address: "Sam@Example.com", reason: "asked us to stop" });
  assert.deepEqual([added.statusCode, added.json().added], [201, true]);
  assert.equal((await call("PUT", "/suppressions", { channel: "email", address: "sam@example.com" })).statusCode, 200, "already there");
  await call("PUT", "/suppressions", { channel: "sms", address: "+15551230009" });

  const listed = (await get("/suppressions?channel=email")).json();
  assert.deepEqual(listed.suppressions.map((s: { address: string; reason: string; source: string }) => [s.address, s.reason, s.source]), [
    ["sam@example.com", "asked us to stop", "manual"],
  ]);
  assert.equal((await get("/suppressions")).json().count, 2);

  // A notification to a suppressed address settles at once.
  const blocked = (await post({ ...requestBody, to: { user_id: 3, email: "sam@example.com" } })).json();
  assert.equal(blocked.status, "failed");

  assert.equal((await call("DELETE", "/suppressions?channel=email&address=sam%40example.com")).statusCode, 204);
  assert.equal((await call("DELETE", "/suppressions?channel=email&address=sam%40example.com")).statusCode, 404);
  assert.equal((await call("DELETE", "/suppressions?channel=email")).statusCode, 400);
  assert.equal((await post({ ...requestBody, to: { user_id: 3, email: "sam@example.com" } })).json().status, "pending");
});

test("suppression requests are validated", async () => {
  assert.equal((await call("PUT", "/suppressions", { channel: "fax", address: "x" })).statusCode, 400);
  assert.equal((await call("PUT", "/suppressions", { channel: "email" })).statusCode, 400);
  assert.equal((await get("/suppressions?channel=fax")).statusCode, 400);
});

// --- Dead letters ----------------------------------------------------------------

test("dead letters are listed with what went wrong on each channel", async () => {
  const id = await deadLetter();
  await post({ ...requestBody, to: { user_id: 2, email: "leo@example.com" } });

  const listed = (await get("/dead-letters")).json();

  assert.equal(listed.count, 1);
  const [dead] = listed.dead_letters;
  assert.deepEqual([dead.id, dead.status, dead.reference], [id, "failed", "42"]);
  assert.equal(dead.last_error, "email: provider answered 503");
  assert.equal(dead.deliveries[0].attempts, 3);
  assert.deepEqual(dead.deliveries.map((d: { channel: string; status: string }) => [d.channel, d.status]), [["email", "failed"]]);
  assert.equal(listed.next, null);
});

test("dead letters page with a cursor and filter by template", async () => {
  const ids = [];
  for (const user of [11, 12, 13]) ids.push(await deadLetter({ ...requestBody, to: { user_id: user, email: `user${user}@example.com` } }));
  const cancelled = await deadLetter({ to: { user_id: 14, email: "user14@example.com" }, template: "event_cancelled", data: { event_title: "Run" } });

  const pageOne = (await get("/dead-letters?limit=2")).json();
  assert.deepEqual(pageOne.dead_letters.map((d: { id: string }) => d.id), [cancelled, ids[2]]);
  assert.ok(pageOne.next);

  const { before_failed_at: failedAt, before_id: beforeId } = pageOne.next;
  const pageTwo = (await get(`/dead-letters?limit=2&before_failed_at=${encodeURIComponent(failedAt)}&before_id=${beforeId}`)).json();
  assert.deepEqual(pageTwo.dead_letters.map((d: { id: string }) => d.id), [ids[1], ids[0]]);

  assert.deepEqual((await get("/dead-letters?template=event_cancelled")).json().dead_letters.map((d: { id: string }) => d.id), [cancelled]);
  assert.equal((await get("/dead-letters?before_id=" + ids[0])).statusCode, 400, "half a cursor is no cursor");
});

test("replaying a dead letter runs its plan again", async () => {
  const id = await deadLetter();

  const response = await call("POST", `/dead-letters/${id}/replay`);

  assert.equal(response.statusCode, 202);
  assert.deepEqual([response.json().status, response.json().run], ["pending", 2]);
  await drain(notifier);
  assert.equal(deliveryOn(await notifier.store.find(id)).status, "sent");
  assert.equal((await get("/dead-letters")).json().count, 0);
});

test("replaying an address that is still suppressed fails again straight away", async () => {
  const id = await deadLetter(requestBody, "reject"); // the rejection suppressed the address

  const response = await call("POST", `/dead-letters/${id}/replay`);

  assert.equal(response.statusCode, 202);
  assert.deepEqual([response.json().status, response.json().deliveries[0].status], ["failed", "suppressed"]);
});

test("only dead letters can be replayed", async () => {
  const { id } = (await post(requestBody)).json();

  assert.equal((await call("POST", `/dead-letters/${id}/replay`)).statusCode, 409);
  assert.equal((await call("POST", "/dead-letters/00000000-0000-4000-8000-000000000000/replay")).statusCode, 409);
  assert.equal((await call("POST", "/dead-letters/nope/replay")).statusCode, 400);
});

test("many dead letters can be replayed at once, optionally by template", async () => {
  const first = await deadLetter({ ...requestBody, to: { user_id: 11, email: "user11@example.com" } });
  const second = await deadLetter({ ...requestBody, to: { user_id: 12, email: "user12@example.com" } });
  const cancelled = await deadLetter({ to: { user_id: 14, email: "user14@example.com" }, template: "event_cancelled", data: { event_title: "Run" } });

  const byTemplate = await call("POST", "/dead-letters/replay", { template: "event_cancelled" });
  assert.deepEqual([byTemplate.statusCode, byTemplate.json().replayed], [202, [cancelled]]);

  const rest = await call("POST", "/dead-letters/replay", { limit: 10 });
  assert.deepEqual(rest.json().replayed, [first, second], "oldest failure first");
  assert.equal((await call("POST", "/dead-letters/replay", { limit: 0 })).statusCode, 400);
});
