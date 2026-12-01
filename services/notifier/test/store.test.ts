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

const events = async () => (await db.pool.query("SELECT type, payload FROM webhook_events ORDER BY created_at")).rows;

test("enqueue stores a queued notification that is due immediately", async () => {
  const notification = await store.enqueue(newNotification());

  assert.equal(notification.status, "queued");
  assert.equal(notification.attempts, 0);
  assert.equal(notification.reference, "42");
  assert.deepEqual(notification.recipient, { user_id: 1, email: "maya@example.com", name: "Maya" });
  assert.deepEqual(await store.find(notification.id), notification);
});

test("claim leases due notifications, oldest first, and counts the attempt", async () => {
  const first = await store.enqueue(newNotification());
  const second = await store.enqueue(newNotification());
  await store.enqueue(newNotification());

  const claimed = await store.claim("worker-a", 2, 5000);

  assert.deepEqual(claimed.map((n) => n.id), [first.id, second.id]);
  for (const notification of claimed) {
    assert.equal(notification.status, "sending");
    assert.equal(notification.attempts, 1);
    assert.equal(notification.locked_by, "worker-a");
    assert.ok(notification.locked_until! > new Date());
  }
  assert.equal((await store.claim("worker-b", 10, 5000)).length, 1, "leased rows are invisible to others");
});

test("concurrent claims never hand out the same notification twice", async () => {
  await Promise.all(Array.from({ length: 12 }, () => store.enqueue(newNotification())));

  const batches = await Promise.all(["a", "b", "c", "d"].map((worker) => store.claim(`worker-${worker}`, 5, 5000)));

  const ids = batches.flat().map((n) => n.id);
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12);
});

test("a notification scheduled for later is not claimed early", async () => {
  const notification = await store.enqueue(newNotification());
  await store.claim("worker-a", 1, 5000);
  await store.retryLater(notification.id, "worker-a", "provider answered 503", 60_000);

  assert.deepEqual(await store.claim("worker-a", 10, 5000), []);
  const stored = await store.find(notification.id);
  assert.equal(stored?.status, "queued");
  assert.equal(stored?.last_error, "provider answered 503");
  assert.equal(stored?.locked_by, null);
});

test("an expired lease lets another worker take over, and fences the first one out", async () => {
  const notification = await store.enqueue(newNotification());
  await store.claim("worker-slow", 1, 0);

  const [taken] = await store.claim("worker-fast", 1, 5000);
  assert.equal(taken?.id, notification.id);
  assert.equal(taken?.attempts, 2);

  assert.equal(await store.markSent(notification.id, "worker-slow", "msg_late"), false, "the slow worker no longer owns it");
  assert.equal(await store.retryLater(notification.id, "worker-slow", "late", 0), false);
  assert.equal(await store.markFailed(notification.id, "worker-slow", "late"), false);
  assert.deepEqual(await events(), [], "and it produced no webhook");

  assert.equal(await store.markSent(notification.id, "worker-fast", "msg_1"), true);
  assert.equal((await store.find(notification.id))?.provider_message_id, "msg_1");
});

test("markSent and markFailed record their webhook event in the same transaction", async () => {
  const sent = await store.enqueue(newNotification({ reference: "sent-ref" }));
  const failed = await store.enqueue(newNotification({ reference: "failed-ref" }));
  await store.claim("worker-a", 2, 5000);

  await store.markSent(sent.id, "worker-a", "msg_1");
  await store.markFailed(failed.id, "worker-a", "provider answered 503");

  const recorded = await events();
  assert.deepEqual(recorded.map((event) => event.type), ["notification.sent", "notification.failed"]);
  assert.equal(recorded[0].payload.notification.reference, "sent-ref");
  assert.equal(recorded[0].payload.notification.status, "sent");
  assert.equal(recorded[1].payload.notification.status, "failed");
  assert.equal(recorded[1].payload.notification.last_error, "provider answered 503");
  assert.equal((await store.find(sent.id))?.sent_at instanceof Date, true);
});

test("release hands a claim back without spending the attempt", async () => {
  const notification = await store.enqueue(newNotification());
  await store.claim("worker-a", 1, 5000);

  assert.equal(await store.release(notification.id, "worker-a"), true);

  const [again] = await store.claim("worker-b", 1, 5000);
  assert.equal(again?.attempts, 1);
});

test("webhook events are claimed under a lease, retried, delivered or abandoned", async () => {
  const notification = await store.enqueue(newNotification());
  await store.claim("worker-a", 1, 5000);
  await store.markSent(notification.id, "worker-a", "msg_1");

  const [event] = await store.claimEvents(10, 5000);
  assert.equal(event?.type, "notification.sent");
  assert.equal(event?.attempts, 1);
  assert.deepEqual(await store.claimEvents(10, 5000), [], "leased");

  await store.retryEventLater(event!.id, "receiver answered 500", 0);
  const [retried] = await store.claimEvents(10, 5000);
  assert.equal(retried?.attempts, 2);

  await store.markEventDelivered(event!.id);
  assert.deepEqual(await store.claimEvents(10, 0), []);
  assert.equal((await store.stats()).webhooks_pending, 0);
});

test("stats summarise the queue", async () => {
  const a = await store.enqueue(newNotification());
  const b = await store.enqueue(newNotification());
  await store.enqueue(newNotification());
  await store.claim("worker-a", 2, 5000);
  await store.markSent(a.id, "worker-a", "msg_1");
  await store.markSent(b.id, "worker-a", "msg_2");
  const [event] = await store.claimEvents(1, 5000);
  await store.abandonEvent(event!.id, "receiver answered 500");

  assert.deepEqual(await store.stats(), {
    queued: 1, sending: 0, sent: 2, failed: 0, oldest_due_seconds: 0, webhooks_pending: 1, webhooks_abandoned: 1,
  });
});
