import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { NotificationStore } from "../src/store.ts";
import { createTestDatabase, newNotification, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;
let store: NotificationStore;

before(async () => {
  db = await createTestDatabase();
  store = new NotificationStore(db.pool);
});
beforeEach(() => db.reset());
after(() => db.drop());

const eventTypes = async () => (await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at")).rows.map((row) => row.type);
const status = async (id: string) => (await store.find(id))?.status;

/** Enqueues a notification and claims it for `worker`. */
async function claimed(worker = "worker-a", leaseMs = 5000) {
  const notification = await store.enqueue(newNotification());
  await store.claim(worker, 1, leaseMs);
  return notification;
}

test("enqueue stores a queued notification that is due immediately", async () => {
  const notification = await store.enqueue(newNotification());

  assert.equal(notification.status, "queued");
  assert.equal(notification.attempts, 0);
  assert.equal(notification.reference, "42");
  assert.deepEqual(await store.find(notification.id), notification);
  assert.equal(await store.dueCount(10), 1);
});

test("claim leases due notifications, oldest first, and counts the attempt", async () => {
  const first = await store.enqueue(newNotification());
  const second = await store.enqueue(newNotification());
  await store.enqueue(newNotification());

  const batch = await store.claim("worker-a", 2, 5000);

  assert.deepEqual(batch.map((n) => n.id), [first.id, second.id]);
  for (const notification of batch) {
    assert.deepEqual([notification.status, notification.attempts, notification.locked_by], ["sending", 1, "worker-a"]);
    assert.ok(notification.locked_until! > new Date());
    assert.ok(notification.attempted_at instanceof Date);
  }
  assert.equal((await store.claim("worker-b", 10, 5000)).length, 1, "leased rows are invisible to others");
  assert.equal(await store.dueCount(10), 0);
});

test("concurrent claims never hand out the same notification twice", async () => {
  await Promise.all(Array.from({ length: 12 }, () => store.enqueue(newNotification())));

  const batches = await Promise.all(["a", "b", "c", "d"].map((worker) => store.claim(`worker-${worker}`, 5, 5000)));

  const ids = batches.flat().map((n) => n.id);
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12);
});

test("markSent records the provider's id, schedules a receipt check, and emits an event", async () => {
  const notification = await claimed();

  assert.equal(await store.markSent(notification.id, "worker-a", "msg_1", 10_000), true);

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.provider_message_id, stored.locked_by], ["sent", "msg_1", null]);
  assert.ok(Math.abs(stored.verify_at!.getTime() - stored.sent_at!.getTime() - 10_000) < 50);
  assert.deepEqual(await eventTypes(), ["notification.sent"]);
});

test("retryLater puts it back for later; a refunded attempt does not count", async () => {
  const notification = await claimed();
  await store.retryLater(notification.id, "worker-a", "provider answered 503", 60_000);

  assert.deepEqual(await store.claim("worker-a", 10, 5000), [], "not due yet");
  let stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.attempts, stored.last_error], ["queued", 1, "provider answered 503"]);

  await db.pool.query("UPDATE notifications SET next_attempt_at = now()");
  await store.claim("worker-a", 1, 5000);
  await store.retryLater(notification.id, "worker-a", "rate limited", 0, { refundAttempt: true });
  stored = (await store.find(notification.id))!;
  assert.equal(stored.attempts, 1, "claimed twice, charged once");
});

test("markFailed is final and emits an event", async () => {
  const notification = await claimed();

  await store.markFailed(notification.id, "worker-a", "provider rejected the message");

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.last_error], ["failed", "provider rejected the message"]);
  assert.ok(stored.failed_at instanceof Date);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

test("a worker that lost its lease cannot settle the row", async () => {
  const notification = await claimed("worker-slow", 0);
  const [taken] = await store.claimForVerification("worker-fast", 1, 5000);
  assert.equal(taken?.id, notification.id);

  assert.equal(await store.markSent(notification.id, "worker-slow", "msg_late", 1000), false);
  assert.equal(await store.retryLater(notification.id, "worker-slow", "late", 0), false);
  assert.equal(await store.markFailed(notification.id, "worker-slow", "late"), false);
  assert.equal(await store.markUnknown(notification.id, "worker-slow", "late", 0), false);
  assert.deepEqual(await eventTypes(), []);
  assert.equal(await status(notification.id), "verifying");
});

test("an expired sending lease is not re-sent: it goes to verification", async () => {
  const notification = await claimed("worker-dead", 0);

  assert.deepEqual(await store.claim("worker-b", 10, 5000), [], "claim() only takes queued work");

  const [verification] = await store.claimForVerification("worker-b", 10, 5000);
  assert.deepEqual([verification?.id, verification?.status, verification?.locked_by], [notification.id, "verifying", "worker-b"]);
  assert.ok(verification!.attempt_age_ms >= 0);
});

test("a row taken over for verification stays reachable if the verifier dies too", async () => {
  const notification = await claimed("worker-dead", 0);

  const [first] = await store.claimForVerification("verifier-that-also-dies", 10, 0);
  assert.equal(first?.id, notification.id);
  assert.ok((await store.find(notification.id))?.verify_at instanceof Date, "the takeover gave it a verify_at");

  const [second] = await store.claimForVerification("verifier-b", 10, 5000);
  assert.deepEqual([second?.id, second?.status, second?.locked_by], [notification.id, "verifying", "verifier-b"]);
});

test("markUnknown parks a send until its verification is due", async () => {
  const notification = await claimed();

  assert.equal(await store.markUnknown(notification.id, "worker-a", "provider timeout", 60_000), true);
  assert.deepEqual(await store.claimForVerification("worker-a", 10, 5000), [], "not due yet");
  assert.deepEqual(await store.claim("worker-a", 10, 5000), [], "and certainly not sendable");

  await db.pool.query("UPDATE notifications SET verify_at = now()");
  const [verification] = await store.claimForVerification("worker-b", 10, 5000);
  assert.equal(verification?.status, "verifying");
  assert.deepEqual(await store.claimForVerification("worker-c", 10, 5000), [], "leased to worker-b");
});

test("a verified send can be confirmed, retried or failed by the verifier that holds it", async () => {
  const confirm = await claimed();
  const retry = await claimed();
  const fail = await claimed();
  for (const n of [confirm, retry, fail]) await store.markUnknown(n.id, "worker-a", "provider timeout", 0);
  await store.claimForVerification("verifier", 10, 5000);

  await store.markSent(confirm.id, "verifier", "msg_1", 1000);
  await store.retryLater(retry.id, "verifier", "provider never received it", 0);
  await store.markFailed(fail.id, "verifier", "provider never received it");

  assert.deepEqual([await status(confirm.id), await status(retry.id), await status(fail.id)], ["sent", "queued", "failed"]);
  assert.equal((await store.find(retry.id))?.verify_at, null);
});

test("sent notifications come up for a receipt check when overdue, and can be rescheduled or left alone", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 0);

  const [overdue] = await store.claimForVerification("worker-b", 10, 5000);
  assert.deepEqual([overdue?.status, overdue?.provider_message_id], ["sent", "msg_1"]);
  assert.ok(overdue!.sent_age_ms! >= 0);

  await store.verifyLater(notification.id, "worker-b", 60_000);
  assert.deepEqual(await store.claimForVerification("worker-b", 10, 5000), []);

  await db.pool.query("UPDATE notifications SET verify_at = now()");
  await store.claimForVerification("worker-b", 10, 5000);
  await store.verifyLater(notification.id, "worker-b", null, "delivery never confirmed");
  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.verify_at, stored.last_error], ["sent", null, "delivery never confirmed"]);
});

test("applyOutcome settles a sent notification by the provider's message id", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 10_000);
  const at = new Date("2026-01-01T10:00:00Z");

  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1", occurredAt: at }), "applied");

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.delivered_at, stored.verify_at], ["delivered", at, null]);
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.delivered"]);
});

test("events say when the thing happened, not when it was recorded", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 10_000);
  const deliveredAt = new Date("2026-01-01T10:00:00Z");

  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1", occurredAt: deliveredAt });

  const { rows } = await db.pool.query("SELECT type, payload FROM webhook_events ORDER BY created_at");
  const sentAt = (await store.find(notification.id))!.sent_at!.toISOString();
  assert.deepEqual(rows.map((row) => [row.type, row.payload.occurred_at]), [
    ["notification.sent", sentAt],
    ["notification.delivered", "2026-01-01T10:00:00.000Z"],
  ]);
  assert.equal(rows[1].payload.notification.sent_at, sentAt, "and the delivered event still carries the send time");
});

test("applyOutcome records a bounce with its reason", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 10_000);

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox does not exist" });

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.last_error], ["bounced", "mailbox does not exist"]);
  assert.ok(stored.bounced_at instanceof Date);
});

test("applyOutcome is idempotent and never overturns a final status", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 10_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });

  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }), "already_final");
  assert.equal(await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1" }), "already_final");

  assert.equal(await status(notification.id), "delivered");
  assert.equal((await eventTypes()).length, 2);
});

test("applyOutcome finds the notification by reference when we never learned the message id", async () => {
  const stillSending = await claimed();
  const unknown = await claimed();
  await store.markUnknown(unknown.id, "worker-a", "provider timeout", 60_000);

  // The receipt beat the send's own response home.
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_7", reference: stillSending.id }), "applied");
  assert.equal(await store.markSent(stillSending.id, "worker-a", "msg_7", 1000), false, "the worker's late answer changes nothing");
  // The send we never heard back from did go out.
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_8", reference: unknown.id }), "applied");

  for (const [n, messageId] of [[stillSending, "msg_7"], [unknown, "msg_8"]] as const) {
    const stored = (await store.find(n.id))!;
    assert.deepEqual([stored.status, stored.provider_message_id, stored.locked_by], ["delivered", messageId, null]);
    assert.ok(stored.sent_at instanceof Date, "being delivered implies having been sent");
  }
});

test("applyOutcome ignores messages that are not ours", async () => {
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x" }), "unknown_message");
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x", reference: "not-a-uuid" }), "unknown_message");
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x", reference: "00000000-0000-4000-8000-000000000000" }), "unknown_message");
});

test("webhook events are claimed under a lease, retried, delivered or abandoned", async () => {
  const notification = await claimed();
  await store.markSent(notification.id, "worker-a", "msg_1", 10_000);

  const [event] = await store.claimEvents(10, 5000);
  assert.deepEqual([event?.type, event?.attempts], ["notification.sent", 1]);
  assert.deepEqual(await store.claimEvents(10, 5000), [], "leased");

  await store.retryEventLater(event!.id, "receiver answered 500", 0);
  const [retried] = await store.claimEvents(10, 5000);
  assert.equal(retried?.attempts, 2);

  await store.markEventDelivered(event!.id);
  assert.deepEqual(await store.claimEvents(10, 0), []);
  assert.equal((await store.stats()).webhooks_pending, 0);
});

test("stats summarise the queue", async () => {
  const sent = await claimed();
  const delivered = await claimed();
  const unknown = await claimed();
  await store.enqueue(newNotification());
  await store.markSent(sent.id, "worker-a", "msg_1", 10_000);
  await store.markSent(delivered.id, "worker-a", "msg_2", 10_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" });
  await store.markUnknown(unknown.id, "worker-a", "provider timeout", 60_000);
  const [event] = await store.claimEvents(1, 5000);
  await store.abandonEvent(event!.id, "receiver answered 500");

  assert.deepEqual(await store.stats(), {
    queued: 1, sending: 0, verifying: 1, sent: 1, delivered: 1, bounced: 0, failed: 0,
    oldest_due_seconds: 0, webhooks_pending: 2, webhooks_abandoned: 1,
  });
});
