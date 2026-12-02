import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { NotificationStore, type NewNotification } from "../src/store.ts";
import { compose } from "../src/templates.ts";
import { createTestDatabase, deliveryOn, maya, newNotification, newStore, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;
let store: NotificationStore;

before(async () => {
  db = await createTestDatabase();
  store = newStore(db);
});
beforeEach(() => db.reset());
after(() => db.drop());

const eventTypes = async () => (await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at, id")).rows.map((row) => row.type);
const events = async () => (await db.pool.query("SELECT type, payload FROM webhook_events ORDER BY created_at")).rows;
const sql = (text: string, params: unknown[] = []) => db.pool.query(text, params);

/** Enqueues a notification and claims its first delivery for `worker`. */
async function claimed(worker = "worker-a", leaseMs = 5000, overrides: Partial<NewNotification> = {}) {
  const notification = await store.enqueue(newNotification(overrides));
  const first = notification.deliveries.find((delivery) => delivery.status === "queued")!;
  const [delivery] = await store.claim(worker, first.channel, 1, leaseMs);
  assert.equal(delivery?.id, first.id);
  return { notification, delivery: delivery! };
}

/** Enqueues, claims and marks sent; returns the provider message id used. */
async function sent(messageId: string, overrides: Partial<NewNotification> = {}) {
  const { notification, delivery } = await claimed("worker-a", 5000, overrides);
  await store.markSent(delivery.id, "worker-a", messageId, 60_000);
  return { notification, delivery };
}

const statusOf = async (notificationId: string) => {
  const notification = (await store.find(notificationId))!;
  return [notification.status, ...notification.deliveries.map((delivery) => `${delivery.channel}:${delivery.status}`)];
};

// --- Intake --------------------------------------------------------------------

test("enqueue stores the notification and queues an e-mail by default", async () => {
  const notification = await store.enqueue(newNotification());

  assert.deepEqual([notification.status, notification.plan, notification.step, notification.run, notification.escalate_at], ["pending", ["email"], 0, 1, null]);
  assert.equal(notification.reference, "42");
  const delivery = deliveryOn(notification);
  assert.deepEqual(
    [delivery.status, delivery.address, delivery.subject, delivery.body, delivery.attempts],
    ["queued", "maya@example.com", "Sam joined Sunday basketball", 'Sam is in for "Sunday basketball".', 0]
  );
  assert.deepEqual(await store.dueCounts(10), { email: 1, push: 0, sms: 0 });
});

test("enqueue with several channels starts only the first, and sets the fallback clock", async () => {
  const notification = await store.enqueue(newNotification({ recipient: maya, channels: ["push", "email", "sms"], fallbackAfterMs: 120_000 }));

  assert.deepEqual(await statusOf(notification.id), ["pending", "push:queued"]);
  assert.ok(Math.abs(notification.escalate_at!.getTime() - notification.created_at.getTime() - 120_000) < 100);
  const push = deliveryOn(notification, "push");
  assert.deepEqual([push.address, push.subject, push.body], ["device-token-maya", "Sam joined Sunday basketball", "Sam joined Sunday basketball"]);
});

test("content is rendered per channel: a text message is one short line", async () => {
  const notification = await store.enqueue(
    newNotification({ recipient: maya, channels: ["sms"], template: "comment_created", data: { author_name: "Leo", event_title: "Sunday basketball", excerpt: "x".repeat(300) } })
  );

  const sms = deliveryOn(notification, "sms");
  assert.equal(sms.subject, null);
  assert.equal(sms.body.length, 160);
  assert.match(sms.body, /^Pickup: Leo on Sunday basketball: x+…$/);
});

test("a channel the recipient has no address for is skipped at once", async () => {
  const notification = await store.enqueue(newNotification({ recipient: { user_id: 2, phone: "+15551230002" }, channels: ["email", "push", "sms"], fallbackAfterMs: 60_000 }));

  assert.deepEqual(await statusOf(notification.id), ["pending", "email:skipped", "push:skipped", "sms:queued"]);
  assert.equal(deliveryOn(notification, "email").last_error, "no email address");
  assert.deepEqual([notification.step, notification.escalate_at], [2, null], "the last channel has nothing to fall back to");
});

test("a notification nobody can receive fails immediately, with an event", async () => {
  const notification = await store.enqueue(newNotification({ recipient: { user_id: 2 }, channels: ["email", "sms"] }));

  assert.deepEqual(await statusOf(notification.id), ["failed", "email:skipped", "sms:skipped"]);
  assert.equal(notification.last_error, "email: no email address; sms: no sms address");
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

// --- Claiming ------------------------------------------------------------------

test("claim leases due deliveries on one channel and counts the attempt", async () => {
  const first = await store.enqueue(newNotification());
  const second = await store.enqueue(newNotification());
  await store.enqueue(newNotification());
  await store.enqueue(newNotification({ recipient: maya, channels: ["sms"] }));

  const batch = await store.claim("worker-a", "email", 2, 5000);

  assert.deepEqual(batch.map((delivery) => delivery.notification_id), [first.id, second.id]);
  for (const delivery of batch) {
    assert.deepEqual([delivery.status, delivery.attempts, delivery.locked_by, delivery.channel], ["sending", 1, "worker-a", "email"]);
    assert.ok(delivery.locked_until! > new Date());
    assert.equal("rank" in delivery, false, "helper columns do not leak out");
  }
  assert.equal((await store.claim("worker-b", "email", 10, 5000)).length, 1, "leased rows are invisible to others");
  assert.deepEqual(await store.dueCounts(10), { email: 0, push: 0, sms: 1 }, "other channels are untouched");
});

test("concurrent claims never hand out the same delivery twice", async () => {
  await Promise.all(Array.from({ length: 12 }, (_unused, index) => store.enqueue(newNotification({ group: `event:${index % 3}` }))));

  const batches = await Promise.all(["a", "b", "c", "d"].map((worker) => store.claim(`worker-${worker}`, "email", 5, 5000)));

  const ids = batches.flat().map((delivery) => delivery.id);
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12);
});

test("fairness: every group gets one out before any group gets a second", async () => {
  // A busy event with a backlog queued first, then two that have a single message each.
  for (let i = 0; i < 6; i += 1) await store.enqueue(newNotification({ group: "event:busy", reference: `busy-${i}` }));
  await store.enqueue(newNotification({ group: "event:quiet", reference: "quiet" }));
  await store.enqueue(newNotification({ reference: "no-group" }));

  const batch = await store.claim("worker-a", "email", 4, 5000);

  assert.deepEqual(batch.map((delivery) => delivery.group_key), ["event:busy", "event:quiet", null, "event:busy"]);
  const references = await Promise.all(batch.map(async (delivery) => (await store.find(delivery.notification_id))!.reference));
  assert.deepEqual(references, ["busy-0", "quiet", "no-group", "busy-1"], "oldest first within a group, and within a round");
});

test("fairness: a group's backlog still drains, in order, once the others are served", async () => {
  for (let i = 0; i < 5; i += 1) await store.enqueue(newNotification({ group: "event:busy", reference: `busy-${i}` }));
  await store.enqueue(newNotification({ group: "event:quiet", reference: "quiet" }));

  const order: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    for (const delivery of await store.claim("worker-a", "email", 2, 5000)) {
      order.push((await store.find(delivery.notification_id))!.reference!);
    }
  }

  assert.deepEqual(order, ["busy-0", "quiet", "busy-1", "busy-2", "busy-3", "busy-4"]);
});

// --- Settling a send -------------------------------------------------------------

test("markSent records the provider's id, schedules a receipt check, and tells the notification", async () => {
  const { notification, delivery } = await claimed();

  assert.equal(await store.markSent(delivery.id, "worker-a", "msg_1", 10_000), true);

  const stored = (await store.find(notification.id))!;
  const email = deliveryOn(stored);
  assert.deepEqual([email.status, email.provider_message_id, email.locked_by], ["sent", "msg_1", null]);
  assert.ok(Math.abs(email.verify_at!.getTime() - email.sent_at!.getTime() - 10_000) < 50);
  assert.deepEqual([stored.status, stored.sent_at], ["pending", email.sent_at]);

  const [event] = await events();
  assert.deepEqual([event.type, event.payload.channel, event.payload.notification.deliveries[0].status], ["notification.sent", "email", "sent"]);
});

test("retryLater puts it back for later; a refunded attempt does not count", async () => {
  const { notification, delivery } = await claimed();
  await store.retryLater(delivery.id, "worker-a", "provider answered 503", 60_000);

  assert.deepEqual(await store.claim("worker-a", "email", 10, 5000), [], "not due yet");
  let email = deliveryOn(await store.find(notification.id));
  assert.deepEqual([email.status, email.attempts, email.last_error], ["queued", 1, "provider answered 503"]);

  await sql("UPDATE deliveries SET next_attempt_at = now()");
  await store.claim("worker-a", "email", 1, 5000);
  await store.retryLater(delivery.id, "worker-a", "rate limited", 0, { refundAttempt: true });
  email = deliveryOn(await store.find(notification.id));
  assert.equal(email.attempts, 1, "claimed twice, charged once");
});

test("markFailed on the only channel fails the notification: a dead letter", async () => {
  const { notification, delivery } = await claimed();

  await store.markFailed(delivery.id, "worker-a", "provider answered 503");

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.last_error], ["failed", "email: provider answered 503"]);
  assert.ok(stored.failed_at instanceof Date);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
  assert.deepEqual((await store.listDeadLetters()).map((dead) => dead.id), [notification.id]);
});

test("a worker that lost its lease cannot settle the row", async () => {
  const { notification, delivery } = await claimed("worker-slow", 0);
  const [taken] = await store.claimForVerification("worker-fast", 1, 5000);
  assert.equal(taken?.id, delivery.id);

  assert.equal(await store.markSent(delivery.id, "worker-slow", "msg_late", 1000), false);
  assert.equal(await store.retryLater(delivery.id, "worker-slow", "late", 0), false);
  assert.equal(await store.markFailed(delivery.id, "worker-slow", "late"), false);
  assert.equal(await store.markUnknown(delivery.id, "worker-slow", "late", 0), false);
  assert.equal(await store.suppressIfListed(delivery.id, "worker-slow"), false);
  assert.deepEqual(await eventTypes(), []);
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:verifying"]);
});

// --- Verifying -------------------------------------------------------------------

test("an expired sending lease is not re-sent: it goes to verification", async () => {
  const { delivery } = await claimed("worker-dead", 0);

  assert.deepEqual(await store.claim("worker-b", "email", 10, 5000), [], "claim() only takes queued work");

  const [verification] = await store.claimForVerification("worker-b", 10, 5000);
  assert.deepEqual([verification?.id, verification?.status, verification?.locked_by], [delivery.id, "verifying", "worker-b"]);
  assert.ok(verification!.attempt_age_ms >= 0);
});

test("a row taken over for verification stays reachable if the verifier dies too", async () => {
  const { delivery } = await claimed("worker-dead", 0);

  const [first] = await store.claimForVerification("verifier-that-also-dies", 10, 0);
  assert.equal(first?.id, delivery.id);
  assert.ok((await store.findDelivery(delivery.id))?.verify_at instanceof Date, "the takeover gave it a verify_at");

  const [second] = await store.claimForVerification("verifier-b", 10, 5000);
  assert.deepEqual([second?.id, second?.status, second?.locked_by], [delivery.id, "verifying", "verifier-b"]);
});

test("markUnknown parks a send until its verification is due", async () => {
  const { delivery } = await claimed();

  assert.equal(await store.markUnknown(delivery.id, "worker-a", "provider timeout", 60_000), true);
  assert.deepEqual(await store.claimForVerification("worker-a", 10, 5000), [], "not due yet");
  assert.deepEqual(await store.claim("worker-a", "email", 10, 5000), [], "and certainly not sendable");

  await sql("UPDATE deliveries SET verify_at = now()");
  const [verification] = await store.claimForVerification("worker-b", 10, 5000);
  assert.equal(verification?.status, "verifying");
  assert.deepEqual(await store.claimForVerification("worker-c", 10, 5000), [], "leased to worker-b");
});

test("a verified send can be confirmed, retried or failed by the verifier that holds it", async () => {
  const confirm = await claimed();
  const retry = await claimed();
  const fail = await claimed();
  for (const { delivery } of [confirm, retry, fail]) await store.markUnknown(delivery.id, "worker-a", "provider timeout", 0);
  await store.claimForVerification("verifier", 10, 5000);

  await store.markSent(confirm.delivery.id, "verifier", "msg_1", 1000);
  await store.retryLater(retry.delivery.id, "verifier", "provider never received it", 0);
  await store.markFailed(fail.delivery.id, "verifier", "provider never received it");

  assert.deepEqual(await statusOf(confirm.notification.id), ["pending", "email:sent"]);
  assert.deepEqual(await statusOf(retry.notification.id), ["pending", "email:queued"]);
  assert.deepEqual(await statusOf(fail.notification.id), ["failed", "email:failed"]);
});

test("sent deliveries come up for a receipt check when overdue, and can be rescheduled", async () => {
  const { delivery } = await claimed();
  await store.markSent(delivery.id, "worker-a", "msg_1", 0);

  const [overdue] = await store.claimForVerification("worker-b", 10, 5000);
  assert.deepEqual([overdue?.status, overdue?.provider_message_id], ["sent", "msg_1"]);
  assert.ok(overdue!.sent_age_ms! >= 0);

  await store.verifyLater(delivery.id, "worker-b", 60_000);
  assert.deepEqual(await store.claimForVerification("worker-b", 10, 5000), []);
});

test("stopWaiting closes an unconfirmed delivery; a late receipt still makes it delivered", async () => {
  const { notification, delivery } = await claimed();
  await store.markSent(delivery.id, "worker-a", "msg_1", 0);
  await store.claimForVerification("worker-b", 10, 5000);

  assert.equal(await store.stopWaiting(delivery.id, "worker-b", "delivery never confirmed"), true);

  assert.deepEqual(await statusOf(notification.id), ["unconfirmed", "email:unconfirmed"]);
  assert.deepEqual(await store.claimForVerification("worker-b", 10, 5000), [], "nobody asks again");
  assert.deepEqual(await store.listDeadLetters(), [], "the provider did take it: not a dead letter");

  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }), "applied");
  assert.deepEqual(await statusOf(notification.id), ["delivered", "email:delivered"]);
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.unconfirmed", "notification.delivered"]);
});

// --- What the provider says ------------------------------------------------------

test("applyOutcome delivers the notification through that channel", async () => {
  const { notification } = await sent("msg_1");
  const at = new Date("2026-01-01T10:00:00Z");

  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1", occurredAt: at }), "applied");

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.delivered_via, stored.delivered_at], ["delivered", "email", at]);
  assert.deepEqual([deliveryOn(stored).status, deliveryOn(stored).verify_at], ["delivered", null]);
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.delivered"]);
});

test("events say when the thing happened, not when it was recorded", async () => {
  const { notification } = await sent("msg_1");

  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1", occurredAt: new Date("2026-01-01T10:00:00Z") });

  const sentAt = (await store.find(notification.id))!.sent_at!.toISOString();
  const recorded = await events();
  assert.deepEqual(recorded.map((event) => [event.type, event.payload.occurred_at]), [
    ["notification.sent", sentAt],
    ["notification.delivered", "2026-01-01T10:00:00.000Z"],
  ]);
  assert.deepEqual([recorded[1].payload.notification.sent_at, recorded[1].payload.notification.delivered_via], [sentAt, "email"]);
});

test("applyOutcome is idempotent and never overturns a settled delivery", async () => {
  const { notification } = await sent("msg_1");
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });

  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }), "already_final");
  assert.equal(await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1" }), "already_final");

  assert.deepEqual(await statusOf(notification.id), ["delivered", "email:delivered"]);
  assert.equal((await eventTypes()).length, 2);
  assert.deepEqual(await store.listSuppressions(), [], "the contradictory bounce suppressed nothing");
});

test("applyOutcome finds the delivery by reference when we never learned the message id", async () => {
  const stillSending = await claimed();
  const unknown = await claimed();
  await store.markUnknown(unknown.delivery.id, "worker-a", "provider timeout", 60_000);

  // The receipt beat the send's own response home.
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_7", reference: stillSending.delivery.id }), "applied");
  assert.equal(await store.markSent(stillSending.delivery.id, "worker-a", "msg_7", 1000), false, "the worker's late answer changes nothing");
  // The send we never heard back from did go out.
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_8", reference: unknown.delivery.id }), "applied");

  for (const [{ notification }, messageId] of [[stillSending, "msg_7"], [unknown, "msg_8"]] as const) {
    const stored = (await store.find(notification.id))!;
    const email = deliveryOn(stored);
    assert.deepEqual([stored.status, email.status, email.provider_message_id, email.locked_by], ["delivered", "delivered", messageId, null]);
    assert.ok(stored.sent_at instanceof Date, "being delivered implies having been sent");
  }
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.delivered", "notification.sent", "notification.delivered"]);
});

test("applyOutcome ignores messages that are not ours", async () => {
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x" }), "unknown_message");
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x", reference: "not-a-uuid" }), "unknown_message");
  assert.equal(await store.applyOutcome({ status: "delivered", providerMessageId: "msg_x", reference: "00000000-0000-4000-8000-000000000000" }), "unknown_message");
});

// --- Fallback --------------------------------------------------------------------

test("a bounce moves straight on to the next channel", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 120_000 });

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox does not exist" });

  const stored = (await store.find(notification.id))!;
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:bounced", "push:queued"]);
  assert.deepEqual([stored.step, stored.escalate_at], [1, null], "push is the last channel");
  assert.deepEqual(await eventTypes(), ["notification.sent"], "nothing final to report yet");
});

test("a channel that fails outright moves on too, and the last failure fails the notification", async () => {
  const { notification, delivery } = await claimed("worker-a", 5000, { recipient: maya, channels: ["email", "sms"] });

  await store.markFailed(delivery.id, "worker-a", "provider answered 503");
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:failed", "sms:queued"]);

  const [sms] = await store.claim("worker-a", "sms", 1, 5000);
  await store.markFailed(sms!.id, "worker-a", "provider answered 503");

  const stored = (await store.find(notification.id))!;
  assert.deepEqual(await statusOf(notification.id), ["failed", "email:failed", "sms:failed"]);
  assert.equal(stored.last_error, "email: provider answered 503; sms: provider answered 503");
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

test("escalation starts the next channel when the first has had its time, and leaves the first running", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push", "sms"], fallbackAfterMs: 60_000 });
  assert.deepEqual(await store.escalateDue(10), [], "not yet");

  await sql("UPDATE notifications SET escalate_at = now()");
  const escalated = await store.escalateDue(10);

  assert.deepEqual(escalated, [{ id: notification.id, from: "email", to: "push" }]);
  const stored = (await store.find(notification.id))!;
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:sent", "push:queued"]);
  assert.ok(stored.escalate_at! > new Date(), "and the clock is running for push now");
  assert.deepEqual(await store.escalateDue(10), [], "an escalation happens once");
});

test("whichever channel delivers first wins; channels not yet sent are cancelled", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
  await store.escalateDue(10);
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:sent", "push:queued"]);

  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });

  const stored = (await store.find(notification.id))!;
  assert.deepEqual(await statusOf(notification.id), ["delivered", "email:delivered", "push:cancelled"]);
  assert.equal(deliveryOn(stored, "push").last_error, "delivered by email");
  assert.deepEqual(await store.claim("worker-a", "push", 10, 5000), [], "the push is never sent");
});

test("if the fallback delivers first, the original arriving later changes nothing", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
  await store.escalateDue(10);
  const [push] = await store.claim("worker-a", "push", 1, 5000);
  await store.markSent(push!.id, "worker-a", "msg_2", 60_000);

  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" });
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.delivered_via], ["delivered", "push"]);
  assert.deepEqual(await statusOf(notification.id), ["delivered", "email:delivered", "push:delivered"]);
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.delivered"], "one delivered event, not two");
});

test("with the plan exhausted, the notification waits for whatever is still out there", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
  await store.escalateDue(10);
  const [push] = await store.claim("worker-a", "push", 1, 5000);

  await store.markFailed(push!.id, "worker-a", "provider answered 503");
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:sent", "push:failed"], "the e-mail may still arrive");

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox does not exist" });
  assert.deepEqual(await statusOf(notification.id), ["failed", "email:bounced", "push:failed"]);
  assert.equal((await store.find(notification.id))!.last_error, "email: mailbox does not exist; push: provider answered 503");
});

test("escalation passes over channels that cannot be tried", async () => {
  const noApp = { user_id: 7, email: "diego@example.com", phone: "+15551230007" };
  const { notification } = await sent("msg_1", { recipient: noApp, channels: ["email", "push", "sms"], fallbackAfterMs: 0 });

  assert.deepEqual(await store.escalateDue(10), [{ id: notification.id, from: "email", to: "sms" }]);

  assert.deepEqual(await statusOf(notification.id), ["pending", "email:sent", "push:skipped", "sms:queued"]);
});

test("escalating onto nothing leaves the notification waiting for what is already out", async () => {
  const emailOnly = { user_id: 8, email: "noor@example.com" };
  const { notification } = await sent("msg_1", { recipient: emailOnly, channels: ["email", "push"], fallbackAfterMs: 0 });

  await store.escalateDue(10);
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:sent", "push:skipped"], "the e-mail may still arrive");
  assert.deepEqual(await eventTypes(), ["notification.sent"]);

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox is full" });
  assert.deepEqual(await statusOf(notification.id), ["failed", "email:bounced", "push:skipped"]);
});

test("escalateDue takes the most overdue first, up to its limit", async () => {
  const ids = [];
  for (let i = 0; i < 3; i += 1) ids.push((await store.enqueue(newNotification({ recipient: maya, channels: ["email", "sms"], fallbackAfterMs: 60_000 }))).id);
  await sql("UPDATE notifications SET escalate_at = now() - interval '1 second' * (CASE id WHEN $1 THEN 10 WHEN $2 THEN 30 ELSE 20 END)", [ids[0], ids[1]]);

  const first = await store.escalateDue(2);

  assert.deepEqual(first.map((escalated) => escalated.id), [ids[1], ids[2]]);
  assert.deepEqual((await store.escalateDue(2)).map((escalated) => escalated.id), [ids[0]]);
});

test("giving up on a confirmation moves on to the next channel", async () => {
  const { notification, delivery } = await sent("msg_1", { recipient: maya, channels: ["email", "sms"] });
  await sql("UPDATE deliveries SET verify_at = now()");
  await store.claimForVerification("worker-b", 10, 5000);

  await store.stopWaiting(delivery.id, "worker-b", "delivery never confirmed");

  assert.deepEqual(await statusOf(notification.id), ["pending", "email:unconfirmed", "sms:queued"]);
});

test("a late bounce on one channel after another delivered changes only that delivery", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
  await store.escalateDue(10);
  const [push] = await store.claim("worker-a", "push", 1, 5000);
  await store.markSent(push!.id, "worker-a", "msg_2", 60_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" });

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox does not exist", hard: true });

  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.status, stored.delivered_via, stored.last_error], ["delivered", "push", null]);
  assert.deepEqual(await statusOf(notification.id), ["delivered", "email:bounced", "push:delivered"]);
  assert.equal((await store.listSuppressions()).length, 1, "the bad address is still worth remembering");
});

// --- Things happening at once (rules 4 and 5) -------------------------------------

test("two channels delivering at the same moment produce one delivered event", async () => {
  for (let round = 0; round < 5; round += 1) {
    await db.reset();
    const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
    await store.escalateDue(10);
    const [push] = await store.claim("worker-a", "push", 1, 5000);
    await store.markSent(push!.id, "worker-a", "msg_2", 60_000);

    const results = await Promise.all([
      store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }),
      store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" }),
    ]);

    assert.deepEqual(results, ["applied", "applied"]);
    assert.equal((await store.find(notification.id))!.status, "delivered");
    assert.equal((await eventTypes()).filter((type) => type === "notification.delivered").length, 1, `round ${round}`);
  }
});

test("a delivery landing while a sibling channel is being claimed neither deadlocks nor loses anything", async () => {
  for (let round = 0; round < 8; round += 1) {
    await db.reset();
    const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
    await store.escalateDue(10);

    const [outcome, batch] = await Promise.all([
      store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }),
      store.claim("worker-a", "push", 1, 5000),
    ]);

    assert.equal(outcome, "applied");
    const stored = (await store.find(notification.id))!;
    assert.equal(stored.status, "delivered");
    // Either the cancellation got there first, or the claim did - never both, never neither.
    const push = deliveryOn(stored, "push");
    assert.equal(push.status, batch.length === 1 ? "sending" : "cancelled", `round ${round}`);
  }
});

test("one channel failing while another delivers never leaves the notification failed", async () => {
  for (let round = 0; round < 8; round += 1) {
    await db.reset();
    const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 });
    await store.escalateDue(10);
    const [push] = await store.claim("worker-a", "push", 1, 5000);

    await Promise.all([
      store.markFailed(push!.id, "worker-a", "provider answered 503"),
      store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" }),
    ]);

    const stored = (await store.find(notification.id))!;
    assert.deepEqual([stored.status, stored.delivered_via, stored.failed_at], ["delivered", "email", null], `round ${round}`);
    assert.deepEqual((await eventTypes()).filter((type) => type !== "notification.sent"), ["notification.delivered"]);
  }
});

test("replaying one dead letter from several places at once starts a single new run", async () => {
  const { notification, delivery } = await claimed();
  await store.markFailed(delivery.id, "worker-a", "provider answered 503");

  const results = await Promise.all(Array.from({ length: 5 }, () => store.replay(notification.id)));

  assert.equal(results.filter(Boolean).length, 1);
  const stored = (await store.find(notification.id))!;
  assert.deepEqual([stored.run, stored.deliveries.map((d) => d.status)], [2, ["queued"]]);
});

test("a delivery that is backing off does not hold up the rest of its group", async () => {
  const first = await claimed("worker-a", 5000, { group: "event:busy", reference: "backing-off" });
  await store.retryLater(first.delivery.id, "worker-a", "provider answered 503", 60_000);
  await store.enqueue(newNotification({ group: "event:busy", reference: "ready" }));

  const batch = await store.claim("worker-a", "email", 5, 5000);

  assert.deepEqual(await Promise.all(batch.map(async (d) => (await store.find(d.notification_id))!.reference)), ["ready"]);
});

test("dueCounts stops counting at the limit it is given", async () => {
  for (let i = 0; i < 6; i += 1) await store.enqueue(newNotification());
  await store.enqueue(newNotification({ recipient: maya, channels: ["sms"] }));

  assert.deepEqual(await store.dueCounts(4), { email: 4, push: 0, sms: 1 });
});

// --- Suppression list ------------------------------------------------------------

test("a bounce suppresses the address, and later notifications pass that channel over", async () => {
  await sent("msg_1", { recipient: maya });
  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox does not exist", hard: true });

  const [suppression] = await store.listSuppressions();
  assert.deepEqual([suppression?.channel, suppression?.address, suppression?.source, suppression?.reason], ["email", "maya@example.com", "bounce", "mailbox does not exist"]);

  const next = await store.enqueue(newNotification({ recipient: { ...maya, email: "Maya@Example.com" }, channels: ["email", "sms"] }));
  assert.deepEqual(await statusOf(next.id), ["pending", "email:suppressed", "sms:queued"]);

  const emailOnly = await store.enqueue(newNotification({ recipient: maya }));
  assert.deepEqual(await statusOf(emailOnly.id), ["failed", "email:suppressed"]);
  assert.equal(emailOnly.last_error, "email: email address is suppressed");
});

test("a soft bounce fails the delivery but leaves the address alone", async () => {
  const { notification } = await sent("msg_1", { recipient: maya, channels: ["email", "sms"] });

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox is full", hard: false });

  assert.deepEqual(await statusOf(notification.id), ["pending", "email:bounced", "sms:queued"], "the fallback still starts");
  assert.deepEqual(await store.listSuppressions(), []);
  const next = await store.enqueue(newNotification({ recipient: maya }));
  assert.deepEqual(await statusOf(next.id), ["pending", "email:queued"], "and the next e-mail is tried as usual");
});

test("an address the provider rejects is suppressed; other permanent failures are not", async () => {
  const rejected = await claimed("worker-a", 5000, { recipient: { user_id: 5, email: "nobody@invalid.test" } });
  const other = await claimed("worker-a", 5000, { recipient: { user_id: 6, email: "fine@example.com" } });

  await store.markFailed(rejected.delivery.id, "worker-a", "provider rejected the message: invalid_recipient", { suppress: true });
  await store.markFailed(other.delivery.id, "worker-a", "provider rejected the message: body too large");

  assert.deepEqual((await store.listSuppressions()).map((s) => [s.address, s.source]), [["nobody@invalid.test", "rejected"]]);
});

test("a delivery queued before its address was suppressed is closed when claimed, not sent", async () => {
  const { notification, delivery } = await claimed("worker-a", 5000, { recipient: maya, channels: ["email", "push"] });
  await store.addSuppression("email", "MAYA@example.com", "asked to stop");

  assert.equal(await store.suppressIfListed(delivery.id, "worker-a"), true);

  assert.deepEqual(await statusOf(notification.id), ["pending", "email:suppressed", "push:queued"]);
  assert.equal(deliveryOn(await store.find(notification.id)).attempts, 0, "it was never attempted");

  const unaffected = await claimed("worker-a", 5000, { recipient: { user_id: 9, email: "leo@example.com" } });
  assert.equal(await store.suppressIfListed(unaffected.delivery.id, "worker-a"), false);
});

test("suppressions can be added, listed per channel, and lifted", async () => {
  assert.equal(await store.addSuppression("email", " Sam@Example.com ", "typo in address"), true);
  assert.equal(await store.addSuppression("email", "sam@example.com", "again"), false, "already listed; the first entry stays");
  await store.addSuppression("sms", "+15551230009", "wrong number");

  assert.deepEqual((await store.listSuppressions({ channel: "email" })).map((s) => [s.address, s.reason, s.source]), [["sam@example.com", "typo in address", "manual"]]);
  assert.equal((await store.listSuppressions()).length, 2);

  assert.equal(await store.removeSuppression("email", "SAM@example.com"), true);
  assert.equal(await store.removeSuppression("email", "sam@example.com"), false);
  const again = await store.enqueue(newNotification({ recipient: { user_id: 3, email: "sam@example.com" } }));
  assert.deepEqual(await statusOf(again.id), ["pending", "email:queued"]);
});

// --- Dead letters and replay -----------------------------------------------------

async function deadLetter(overrides: Partial<NewNotification> = {}) {
  const { notification, delivery } = await claimed("worker-a", 5000, overrides);
  await store.markFailed(delivery.id, "worker-a", "provider answered 503");
  return notification;
}

test("dead letters are listed newest first, by template, a page at a time", async () => {
  const first = await deadLetter({ reference: "first" });
  const second = await deadLetter({ reference: "second", template: "event_cancelled", data: { event_title: "Run" } });
  const third = await deadLetter({ reference: "third" });
  await store.enqueue(newNotification({ reference: "healthy" }));

  const pageOne = await store.listDeadLetters({ limit: 2 });
  assert.deepEqual(pageOne.map((dead) => dead.reference), ["third", "second"]);
  assert.equal(pageOne[0]!.deliveries[0]!.last_error, "provider answered 503");

  const last = pageOne.at(-1)!;
  const pageTwo = await store.listDeadLetters({ limit: 2, before: { failedAt: last.failed_at!, id: last.id } });
  assert.deepEqual(pageTwo.map((dead) => dead.id), [first.id]);

  assert.deepEqual((await store.listDeadLetters({ template: "event_cancelled" })).map((dead) => dead.id), [second.id]);
  assert.equal(third.status, "pending", "(the object from before it failed)");
});

test("replay starts a fresh run of the whole plan", async () => {
  const dead = await deadLetter({ recipient: { user_id: 1, email: "maya@example.com" }, channels: ["email", "sms"] });
  assert.deepEqual(await statusOf(dead.id), ["failed", "email:failed", "sms:skipped"]);

  const replayed = (await store.replay(dead.id))!;

  assert.deepEqual([replayed.status, replayed.run, replayed.last_error, replayed.failed_at, replayed.sent_at], ["pending", 2, null, null, null]);
  assert.deepEqual(await statusOf(dead.id), ["pending", "email:queued"], "only the new run's deliveries are shown");
  assert.deepEqual(await store.listDeadLetters(), []);
  assert.equal((await sql("SELECT count(*) FROM deliveries WHERE notification_id = $1", [dead.id])).rows[0].count, "3", "the old run is kept as history");

  const [again] = await store.claim("worker-a", "email", 1, 5000);
  await store.markSent(again!.id, "worker-a", "msg_2", 60_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" });
  assert.deepEqual(await statusOf(dead.id), ["delivered", "email:delivered"]);
});

test("only dead letters can be replayed", async () => {
  const { notification: delivered } = await sent("msg_1");
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });
  const healthy = await store.enqueue(newNotification());

  assert.equal(await store.replay(healthy.id), null);
  assert.equal(await store.replay(delivered.id), null);
  assert.equal(await store.replay("00000000-0000-4000-8000-000000000000"), null);
});

test("what a delivery from before a replay does later is recorded on it and otherwise ignored", async () => {
  const { notification, delivery } = await claimed();
  await store.markUnknown(delivery.id, "worker-a", "provider timeout", 60_000);
  // An operator force-fails and replays it while the old send's outcome is still unknown.
  await sql("UPDATE notifications SET status = 'failed', failed_at = now() WHERE id = $1", [notification.id]);
  await store.replay(notification.id);

  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_old", reference: delivery.id });

  assert.equal((await store.findDelivery(delivery.id))?.status, "delivered", "the fact is recorded");
  assert.deepEqual(await statusOf(notification.id), ["pending", "email:queued"], "but the new run carries on");
});

test("replayMany replays the oldest failures first, optionally of one template", async () => {
  const oldest = await deadLetter({ reference: "oldest" });
  const cancelled = await deadLetter({ reference: "cancelled", template: "event_cancelled", data: { event_title: "Run" } });
  const newest = await deadLetter({ reference: "newest" });

  assert.deepEqual(await store.replayMany({ limit: 10, template: "event_cancelled" }), [cancelled.id]);
  assert.deepEqual(await store.replayMany({ limit: 1 }), [oldest.id]);
  assert.deepEqual((await store.listDeadLetters()).map((dead) => dead.id), [newest.id]);
});

// --- Digests ---------------------------------------------------------------------

const commentBy = (author: string, overrides: Partial<NewNotification> = {}): NewNotification =>
  newNotification({
    reference: `comment-by-${author.toLowerCase()}`,
    template: "comment_created",
    data: { author_name: author, event_title: "Sunday basketball", excerpt: `${author} says hi`, event_id: 3 },
    group: "event:3",
    digest: { key: "comments:event:3", windowMs: 60_000 },
    ...overrides,
  });
const closeWindows = () => sql("UPDATE notifications SET release_at = now() WHERE status = 'held'");
/** The digest a member was merged into. */
const digestOf = async (memberId: string) => (await store.find((await store.find(memberId))!.merged_into!))!;

test("a notification posted for digesting is held: nothing is queued yet", async () => {
  const held = await store.enqueue(commentBy("Leo"));

  assert.deepEqual([held.status, held.digest_key, held.deliveries.length], ["held", "1:comments:event:3", 0]);
  assert.ok(Math.abs(held.release_at!.getTime() - held.created_at.getTime() - 60_000) < 100);
  assert.deepEqual(await store.dueCounts(10), { email: 0, push: 0, sms: 0 });
  assert.deepEqual(await store.releaseDigests(10, 20), [], "its window is still open");
  assert.deepEqual(await eventTypes(), []);
});

test("a notification that is alone when its window closes goes out as itself", async () => {
  const held = await store.enqueue(commentBy("Leo"));
  await closeWindows();

  const released = await store.releaseDigests(10, 20);

  assert.deepEqual(released, [{ key: "1:comments:event:3", size: 1, digestId: null }]);
  const stored = (await store.find(held.id))!;
  assert.deepEqual([stored.status, stored.merged_into, stored.release_at], ["pending", null, null]);
  assert.deepEqual([deliveryOn(stored).status, deliveryOn(stored).subject], ["queued", "New comment on Sunday basketball"]);
  assert.equal((await store.stats()).digests, 0);
});

test("several notifications in one bucket become a single digest", async () => {
  const members = [];
  for (const author of ["Leo", "Sam", "Priya"]) members.push(await store.enqueue(commentBy(author)));
  await closeWindows();

  const [bucket] = await store.releaseDigests(10, 20);

  assert.deepEqual([bucket?.key, bucket?.size], ["1:comments:event:3", 3]);
  const digest = (await store.find(bucket!.digestId!))!;
  assert.deepEqual([digest.template, digest.status, digest.group_key, digest.plan, digest.reference], ["digest", "pending", "event:3", ["email"], null]);
  const email = deliveryOn(digest);
  assert.equal(email.subject, "3 updates on Sunday basketball");
  assert.equal(email.body, "- Leo on Sunday basketball: Leo says hi\n- Sam on Sunday basketball: Sam says hi\n- Priya on Sunday basketball: Priya says hi");

  for (const member of members) {
    const stored = (await store.find(member.id))!;
    assert.deepEqual([stored.status, stored.merged_into], ["pending", digest.id]);
    assert.equal(deliveryOn(stored).id, email.id, "a member shows the digest's delivery as its own");
  }
  assert.deepEqual(await store.dueCounts(10), { email: 1, push: 0, sms: 0 }, "one e-mail, not three");
  assert.deepEqual([(await store.stats()).digests, (await store.stats()).notifications.pending], [1, 3]);
});

test("buckets are per recipient and per key", async () => {
  const leo = { user_id: 2, email: "leo@example.com", name: "Leo" };
  await store.enqueue(commentBy("Sam"));
  await store.enqueue(commentBy("Priya"));
  await store.enqueue(commentBy("Sam", { recipient: leo }));
  await store.enqueue(commentBy("Sam", { digest: { key: "comments:event:4", windowMs: 60_000 } }));
  await closeWindows();

  const released = await store.releaseDigests(10, 20);

  assert.deepEqual(
    released.map((bucket) => [bucket.key, bucket.size, bucket.digestId !== null]).sort(),
    [["1:comments:event:3", 2, true], ["1:comments:event:4", 1, false], ["2:comments:event:3", 1, false]]
  );
});

test("a full bucket is closed early; a later arrival starts a new one", async () => {
  for (const author of ["Leo", "Sam", "Priya"]) await store.enqueue(commentBy(author));

  const [bucket] = await store.releaseDigests(10, 3);
  assert.deepEqual([bucket?.size, bucket?.digestId !== null], [3, true], "no need to wait out the window");

  const late = await store.enqueue(commentBy("Jonas"));
  assert.deepEqual([late.status, late.merged_into], ["held", null]);
  assert.deepEqual(await store.releaseDigests(10, 3), []);
  assert.equal(deliveryOn(await store.find(bucket!.digestId!)).subject, "3 updates on Sunday basketball", "the digest that went out is not rewritten");
});

test("two instances closing the same bucket produce one digest", async () => {
  for (const author of ["Leo", "Sam", "Priya"]) await store.enqueue(commentBy(author));
  await closeWindows();

  const results = await Promise.all(Array.from({ length: 4 }, () => store.releaseDigests(10, 20)));

  assert.equal(results.flat().length, 1);
  assert.equal((await store.stats()).digests, 1);
  assert.deepEqual(await store.dueCounts(10), { email: 1, push: 0, sms: 0 });
});

test("what happens to a digest is reported once per member, with the member's own reference", async () => {
  const members = [await store.enqueue(commentBy("Leo")), await store.enqueue(commentBy("Sam"))];
  await closeWindows();
  await store.releaseDigests(10, 20);
  const [delivery] = await store.claim("worker-a", "email", 1, 5000);

  await store.markSent(delivery!.id, "worker-a", "msg_1", 60_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });

  for (const member of members) {
    const stored = (await store.find(member.id))!;
    assert.deepEqual([stored.status, stored.delivered_via, stored.delivered_at !== null, stored.sent_at !== null], ["delivered", "email", true, true]);
  }
  const recorded = await events();
  assert.deepEqual(recorded.map((event) => [event.type, event.payload.notification.reference]).sort(), [
    ["notification.delivered", "comment-by-leo"],
    ["notification.delivered", "comment-by-sam"],
    ["notification.sent", "comment-by-leo"],
    ["notification.sent", "comment-by-sam"],
  ]);
  const delivered = recorded.find((event) => event.type === "notification.delivered")!.payload.notification;
  assert.deepEqual([delivered.status, delivered.digest_id, delivered.deliveries.length], ["delivered", (await digestOf(members[0]!.id)).id, 1]);
});

test("a digest falls back between channels like any other notification", async () => {
  const member = await store.enqueue(commentBy("Leo", { recipient: maya, channels: ["email", "push"] }));
  await store.enqueue(commentBy("Sam", { recipient: maya, channels: ["email", "push"] }));
  await closeWindows();
  await store.releaseDigests(10, 20);
  const [email] = await store.claim("worker-a", "email", 1, 5000);
  await store.markSent(email!.id, "worker-a", "msg_1", 60_000);

  await store.applyOutcome({ status: "bounced", providerMessageId: "msg_1", reason: "mailbox is full" });

  const digest = await digestOf(member.id);
  assert.deepEqual(digest.deliveries.map((delivery) => `${delivery.channel}:${delivery.status}`), ["email:bounced", "push:queued"]);
  assert.equal(deliveryOn(digest, "push").body, "Sam on Sunday basketball: Sam says hi (+1 more)");
  assert.equal((await store.find(member.id))!.status, "pending");
});

test("a failed digest is one dead letter, and replaying it puts its members back in play", async () => {
  const members = [await store.enqueue(commentBy("Leo")), await store.enqueue(commentBy("Sam"))];
  await closeWindows();
  await store.releaseDigests(10, 20);
  const [delivery] = await store.claim("worker-a", "email", 1, 5000);
  await store.markFailed(delivery!.id, "worker-a", "provider answered 503");

  const dead = await store.listDeadLetters();
  assert.deepEqual(dead.map((letter) => letter.template), ["digest"], "listed once, not once per member");
  for (const member of members) {
    assert.deepEqual([(await store.find(member.id))!.status, (await store.find(member.id))!.last_error], ["failed", "email: provider answered 503"]);
  }
  assert.equal(await store.replay(members[0]!.id), null, "a member cannot be replayed on its own");
  assert.deepEqual((await eventTypes()).sort(), ["notification.failed", "notification.failed"]);

  const replayed = (await store.replay(dead[0]!.id))!;

  assert.deepEqual([replayed.status, replayed.run, deliveryOn(replayed).status], ["pending", 2, "queued"]);
  for (const member of members) {
    const stored = (await store.find(member.id))!;
    assert.deepEqual([stored.status, stored.last_error, stored.failed_at], ["pending", null, null]);
  }
});

test("a digest whose every address is suppressed fails on the spot, for every member", async () => {
  await store.addSuppression("email", "maya@example.com", "bounced last week");
  const members = [await store.enqueue(commentBy("Leo")), await store.enqueue(commentBy("Sam"))];
  await closeWindows();

  await store.releaseDigests(10, 20);

  for (const member of members) assert.equal((await store.find(member.id))!.status, "failed");
  assert.deepEqual(await eventTypes(), ["notification.failed", "notification.failed"]);
});

test("held notifications are never purged; members and digests are, once finished and old", async () => {
  const day = 24 * 60 * 60 * 1000;
  const waiting = await store.enqueue(commentBy("Jonas", { digest: { key: "comments:event:9", windowMs: 60_000 } }));
  const members = [await store.enqueue(commentBy("Leo")), await store.enqueue(commentBy("Sam"))];
  await sql("UPDATE notifications SET release_at = now() WHERE id = ANY($1::uuid[])", [members.map((member) => member.id)]);
  const [bucket] = await store.releaseDigests(10, 20);
  const [delivery] = await store.claim("worker-a", "email", 1, 5000);
  await store.markSent(delivery!.id, "worker-a", "msg_1", 60_000);
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });
  await sql("UPDATE webhook_events SET delivered_at = now()");
  await sql("UPDATE notifications SET updated_at = now() - interval '30 days'");

  assert.equal((await store.purge(14 * day)).notifications, 3, "the digest and its two members");
  assert.equal(await store.find(bucket!.digestId!), null);
  assert.equal((await store.find(waiting.id))?.status, "held");
});

// --- Housekeeping ----------------------------------------------------------------

test("purge removes notifications that finished long ago, with their deliveries and events", async () => {
  const day = 24 * 60 * 60 * 1000;
  const old = await sent("msg_old");
  const recent = await sent("msg_recent");
  const pending = await store.enqueue(newNotification());
  for (const id of ["msg_old", "msg_recent"]) await store.applyOutcome({ status: "delivered", providerMessageId: id });
  await sql("UPDATE webhook_events SET delivered_at = now()");
  await sql("UPDATE notifications SET updated_at = now() - interval '30 days' WHERE id = ANY($1::uuid[])", [[old.notification.id, pending.id]]);
  await sql("UPDATE webhook_events SET created_at = now() - interval '30 days' WHERE notification_id = $1", [old.notification.id]);

  const result = await store.purge(14 * day);

  assert.deepEqual(result, { notifications: 1, webhook_events: 0 }, "its events went with it, by cascade");
  assert.equal(await store.find(old.notification.id), null);
  assert.equal(await store.findDelivery(old.delivery.id), null);
  assert.ok(await store.find(recent.notification.id));
  assert.ok(await store.find(pending.id), "unfinished work is never purged, however old");
});

test("purge keeps dead letters three times as long, and anything with an undelivered event", async () => {
  const day = 24 * 60 * 60 * 1000;
  const dead = await deadLetter();
  const untold = await sent("msg_untold");
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_untold" });
  await sql("UPDATE webhook_events SET delivered_at = now() WHERE notification_id = $1", [dead.id]);
  await sql("UPDATE notifications SET updated_at = now() - interval '30 days'");

  assert.deepEqual(await store.purge(14 * day), { notifications: 0, webhook_events: 0 });
  assert.ok(await store.find(dead.id), "30 days is less than 3 x 14");
  assert.ok(await store.find(untold.notification.id), "Rails has not been told yet");

  await sql("UPDATE notifications SET updated_at = now() - interval '50 days'");
  assert.equal((await store.purge(14 * day)).notifications, 1);
  assert.equal(await store.find(dead.id), null);
});

test("purge removes old delivered webhook events and works through a backlog in batches", async () => {
  const day = 24 * 60 * 60 * 1000;
  for (let i = 0; i < 5; i += 1) await sent(`msg_${i}`);
  await sql("UPDATE webhook_events SET delivered_at = now(), created_at = now() - interval '30 days'");

  assert.deepEqual(await store.purge(14 * day, { batchSize: 2, maxBatches: 2 }), { notifications: 0, webhook_events: 4 }, "bounded per call");
  assert.deepEqual(await store.purge(14 * day, { batchSize: 2 }), { notifications: 0, webhook_events: 1 });
});

test("a maintenance task is claimed by one instance per interval", async () => {
  const claims = await Promise.all(Array.from({ length: 6 }, () => store.claimMaintenance("purge", 60_000)));
  assert.equal(claims.filter(Boolean).length, 1);

  assert.equal(await store.claimMaintenance("purge", 60_000), false, "not again within the interval");
  assert.equal(await store.claimMaintenance("purge", 0), true, "but once the interval has passed");

  await store.recordMaintenance("purge", { notifications: 3 });
  const { maintenance } = await store.stats();
  assert.deepEqual(maintenance.purge?.last_result, { notifications: 3 });
  assert.ok(maintenance.purge?.last_run_at);
});

// --- Logging ---------------------------------------------------------------------

function loggingStore(trace: boolean) {
  const lines: string[] = [];
  const log = { info: (message: string) => void lines.push(message), error: (message: string) => void lines.push(`ERROR ${message}`) };
  return { lines, traced: new NotificationStore(db.pool, compose, { log, trace }) };
}

test("the store announces itself once when it is created", () => {
  const { lines } = loggingStore(false);

  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^store\.ts: NotificationStore ready with \d+ operations; start with TRACE_STORE=1 to log each one as it runs$/);
});

test("without tracing, operations log nothing", async () => {
  const { lines, traced } = loggingStore(false);

  await traced.enqueue(newNotification());
  await traced.claim("worker-a", "email", 1, 5000);

  assert.equal(lines.length, 1, "only the start-up line");
});

test("with tracing, each operation logs what it was called with, what came back, and how long it took", async () => {
  const { lines, traced } = loggingStore(true);

  const notification = await traced.enqueue(newNotification());
  const [delivery] = await traced.claim("worker-a", "email", 1, 5000);
  await traced.markSent(delivery!.id, "worker-a", "msg_1", 60_000);

  assert.match(lines[0]!, /tracing is on/);
  const calls = lines.slice(1).map((line) => line.replace(/ in \d+ms$/, ""));
  assert.ok(calls.includes(`store.ts: enqueue({reference, recipient, template, data}) -> pending ${notification.id.slice(0, 8)}`), calls.join("\n"));
  assert.ok(calls.includes('store.ts: claim("worker-a", "email", 1, 5000) -> 1 row(s)'));
  assert.ok(calls.includes(`store.ts: markSent("${delivery!.id}", "worker-a", "msg_1", 60000) -> true`));
  // The internal steps a call sets off are traced too.
  assert.ok(calls.some((line) => line.startsWith("store.ts: startNextChannel(")), "enqueue started the first channel");
  assert.ok(calls.some((line) => line.startsWith("store.ts: progress(")), "markSent brought the notification up to date");
  assert.ok(lines.slice(1).every((line) => / in \d+ms$/.test(line)));
});

test("with tracing, calls that find nothing are counted, not logged one by one", async () => {
  const { lines, traced } = loggingStore(true);

  for (let i = 0; i < 5; i += 1) {
    await traced.claim("worker-a", "email", 4, 5000);
    await traced.escalateDue(10);
    await traced.dueCounts(4);
  }

  assert.equal(lines.length, 1, "fifteen empty polls, no lines (the summary comes every ten seconds)");
});

test("with tracing, an operation that throws is logged as an error and still throws", async () => {
  const { lines, traced } = loggingStore(true);

  await assert.rejects(traced.findDelivery("not-a-uuid"));

  assert.match(lines.at(-1)!, /^ERROR store\.ts: findDelivery\("not-a-uuid"\) threw after \d+ms: invalid input syntax for type uuid/);
});

// --- Webhook outbox and stats ----------------------------------------------------

test("webhook events are claimed under a lease, retried, delivered or abandoned", async () => {
  await sent("msg_1");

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

test("stats summarise notifications, each channel's queue, and the lists", async () => {
  await sent("msg_1");
  await sent("msg_2", { recipient: maya, channels: ["sms"] });
  await store.applyOutcome({ status: "delivered", providerMessageId: "msg_2" });
  await deadLetter();
  await store.enqueue(newNotification());
  await store.enqueue(newNotification({ recipient: maya, channels: ["push"] }));
  await store.addSuppression("sms", "+15551230009", "wrong number");

  const stats = await store.stats();

  assert.deepEqual(stats.notifications, { held: 0, pending: 3, delivered: 1, unconfirmed: 0, failed: 1 });
  assert.deepEqual(stats.channels.email, { due: 1, oldest_due_seconds: 0, sent: 1, failed: 1, queued: 1 });
  assert.deepEqual(stats.channels.push, { due: 1, oldest_due_seconds: 0, queued: 1 });
  assert.deepEqual(stats.channels.sms, { due: 0, oldest_due_seconds: 0, delivered: 1 });
  assert.deepEqual([stats.suppressions, stats.webhooks_pending, stats.webhooks_abandoned], [1, 4, 0]);
});
