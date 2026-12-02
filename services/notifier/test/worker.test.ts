import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { DeliveryStatus } from "../src/store.ts";
import { createTestDatabase, deliveryOn, drain, FakeProvider, maya, newNotification, testNotifier, type TestDatabase, type TestNotifier } from "./helpers.ts";

let db: TestDatabase;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(() => db.reset());
after(() => db.drop());

const eventTypes = async () => (await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at")).rows.map((row) => row.type);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const makeDue = () => db.pool.query("UPDATE deliveries SET verify_at = now() WHERE verify_at IS NOT NULL");

/** The notification's overall status followed by `channel:status` for each delivery. */
async function statusOf(notifier: TestNotifier, notificationId: string): Promise<string[]> {
  const notification = (await notifier.store.find(notificationId))!;
  return [notification.status, ...notification.deliveries.map((delivery) => `${delivery.channel}:${delivery.status}`)];
}
const emailOf = async (notifier: TestNotifier, notificationId: string) => deliveryOn(await notifier.store.find(notificationId));
const emailStatus = async (notifier: TestNotifier, notificationId: string): Promise<DeliveryStatus> => (await emailOf(notifier, notificationId)).status;

// --- Sending -----------------------------------------------------------------

test("sends a queued delivery, tagging it with its own id so it can be found again", async () => {
  const notifier = testNotifier(db);
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts, email.provider_message_id], ["sent", 1, "msg_1"]);
  assert.deepEqual(
    notifier.provider.messages.map((m) => [m.channel, m.to, m.subject, m.reference]),
    [["email", "maya@example.com", "Sam joined Sunday basketball", email.id]]
  );
  assert.deepEqual(await eventTypes(), ["notification.sent"]);
});

test("a temporary failure is retried until it goes through", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 5 } });
  notifier.provider.script = ["refuse", "refuse", "accept"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts], ["sent", 3]);
  assert.equal(notifier.provider.messages.length, 1);
});

test("a delivery that keeps failing fails after maxAttempts, and with it the notification", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 3 } });
  notifier.provider.script = ["refuse", "refuse", "refuse", "refuse"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts, email.last_error], ["failed", 3, "provider answered 503"]);
  assert.equal(notifier.provider.sends, 3);
  assert.deepEqual(await statusOf(notifier, queued.id), ["failed", "email:failed"]);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

test("a retry is not attempted before its backoff has passed", async () => {
  const notifier = testNotifier(db, { worker: { backoffBaseMs: 60_000, backoffCapMs: 60_000 } }, { random: () => 0.5 });
  notifier.provider.script = ["refuse"];
  const queued = await notifier.store.enqueue(newNotification());

  assert.equal(await drain(notifier), 1, "one attempt, then nothing is due");

  const email = await emailOf(notifier, queued.id);
  const waitMs = email.next_attempt_at.getTime() - email.updated_at.getTime();
  assert.ok(Math.abs(waitMs - 30_000) < 1000, `expected ~30s of backoff, got ${waitMs}ms`);
});

test("a rejected address fails at once, is suppressed, and does not alarm the breaker", async () => {
  const notifier = testNotifier(db, { breaker: { failureThreshold: 1 } });
  notifier.provider.script = ["reject"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts], ["failed", 1]);
  assert.match(email.last_error ?? "", /invalid_recipient/);
  assert.equal(notifier.provider.sends, 1);
  assert.equal((await notifier.breakers.email.snapshot()).state, "closed");
  assert.deepEqual((await notifier.store.listSuppressions()).map((s) => [s.channel, s.address, s.source]), [["email", "maya@example.com", "rejected"]]);

  // The next notification to that address is not even attempted.
  const next = await notifier.store.enqueue(newNotification());
  await drain(notifier);
  assert.deepEqual(await statusOf(notifier, next.id), ["failed", "email:suppressed"]);
  assert.equal(notifier.provider.sends, 1);
});

test("being rate limited pauses the channel and is not held against the message", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 1 }, breaker: { failureThreshold: 1 } });
  notifier.provider.script = [{ rateLimited: 60 }];
  const queued = await notifier.store.enqueue(newNotification());
  const other = await notifier.store.enqueue(newNotification());

  await notifier.worker.tick();
  await notifier.worker.idle();

  // Both were claimed together; the second went out before the first came back with the 429.
  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts, email.last_error], ["queued", 0, "provider says we are sending too fast"]);
  assert.equal(await emailStatus(notifier, other.id), "sent");
  assert.equal((await notifier.breakers.email.snapshot()).state, "closed", "a 429 says nothing about the provider's health");

  assert.equal(await notifier.limiters.email.available(), 0);
  assert.equal(await notifier.worker.tick(), 0, "no e-mail goes out while the penalty lasts");

  await wait(80);
  await drain(notifier);
  assert.equal(await emailStatus(notifier, queued.id), "sent", "even with maxAttempts 1: the refused try did not count");
});

// --- Unknown outcomes ----------------------------------------------------------

test("a send that timed out is NOT retried; the provider is asked, and it had accepted it", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["ghost"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts, email.provider_message_id], ["sent", 1, "msg_1"]);
  assert.equal(notifier.provider.sends, 1, "sent once");
  assert.equal(notifier.provider.messages.length, 1, "and the user gets one e-mail");
  assert.deepEqual(await eventTypes(), ["notification.sent"]);
});

test("a send that timed out without being accepted is retried once the provider confirms it has nothing", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["lost", "accept"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.attempts], ["sent", 2]);
  assert.equal(notifier.provider.messages.length, 1);
});

test("'not found' is not trusted until the provider's search has had time to catch up", async () => {
  const notifier = testNotifier(db, { worker: { lookupSlaMs: 60_000 } });
  notifier.provider.script = ["ghost"];
  notifier.provider.searchable = false; // accepted, but not in the search index yet
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);
  assert.equal(await emailStatus(notifier, queued.id), "verifying", "parked until the lookup can be trusted");

  // Asked too early: nothing found, and that proves nothing.
  await makeDue();
  await drain(notifier);
  const email = await emailOf(notifier, queued.id);
  assert.equal(email.status, "verifying");
  assert.ok(email.verify_at!.getTime() - Date.now() > 50_000, "rescheduled for when the wait is over");
  assert.equal(notifier.provider.sends, 1, "and above all, not sent again");

  // The index catches up.
  notifier.provider.searchable = true;
  await makeDue();
  await drain(notifier);
  assert.equal(await emailStatus(notifier, queued.id), "sent");
  assert.equal(notifier.provider.messages.length, 1);
});

test("a send interrupted by a crash is looked up, not blindly re-sent", async () => {
  const provider = new FakeProvider();
  const crashed = testNotifier(db, { instance: "crashed", worker: { leaseMs: 0 } }, { provider });
  const queued = await crashed.store.enqueue(newNotification());
  // The crashed instance claimed the row and got the e-mail out, but died before recording it.
  const [claimed] = await crashed.store.claim("crashed", "email", 1, 0);
  await provider.send({ channel: "email", to: claimed!.address!, subject: claimed!.subject, body: claimed!.body, reference: claimed!.id });

  const survivor = testNotifier(db, { instance: "survivor" }, { provider });
  await drain(survivor);

  const email = await emailOf(survivor, queued.id);
  assert.deepEqual([email.status, email.provider_message_id], ["sent", "msg_1"]);
  assert.equal(provider.messages.length, 1, "one e-mail, despite the crash");
});

test("if the provider cannot be asked, the question is put again later", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["ghost"];
  notifier.provider.lookupsFail = true;
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);
  assert.equal(await emailStatus(notifier, queued.id), "verifying");
  assert.equal(notifier.provider.sends, 1);

  notifier.provider.lookupsFail = false;
  await makeDue();
  await drain(notifier);
  assert.equal(await emailStatus(notifier, queued.id), "sent");
});

test("a timeout that exhausts the attempts fails only after the provider confirms nothing was sent", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 1 } });
  notifier.provider.script = ["lost"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const email = await emailOf(notifier, queued.id);
  assert.deepEqual([email.status, email.last_error], ["failed", "provider never received it"]);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

// --- Delivery confirmation -------------------------------------------------------

test("when a receipt is overdue the worker asks, and records delivery or bounce", async () => {
  const notifier = testNotifier(db, { worker: { receiptTimeoutMs: 0 } });
  const delivered = await notifier.store.enqueue(newNotification());
  const bounced = await notifier.store.enqueue(newNotification({ recipient: { user_id: 2, email: "leo@example.com" } }));
  await notifier.worker.tick();
  await notifier.worker.idle();
  notifier.provider.settle("msg_1", "delivered");
  notifier.provider.settle("msg_2", "bounced");

  await drain(notifier);

  const first = (await notifier.store.find(delivered.id))!;
  assert.deepEqual([first.status, first.delivered_via, first.delivered_at?.toISOString()], ["delivered", "email", "2026-01-01T10:00:00.000Z"]);
  assert.deepEqual(await statusOf(notifier, bounced.id), ["failed", "email:bounced"]);
  assert.equal((await emailOf(notifier, bounced.id)).last_error, "mailbox does not exist");
  assert.deepEqual((await eventTypes()).sort(), ["notification.delivered", "notification.failed", "notification.sent", "notification.sent"]);
});

test("a message still in transit is checked again later, and eventually closed as unconfirmed", async () => {
  const notifier = testNotifier(db, { worker: { receiptTimeoutMs: 0, receiptGiveUpMs: 60_000, backoffCapMs: 30_000 } });
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier, 3).catch(() => {}); // sent, checked, still "accepted" at the provider
  const email = await emailOf(notifier, queued.id);
  assert.equal(email.status, "sent");
  assert.ok(email.verify_at !== null, "another check is scheduled");

  await db.pool.query("UPDATE deliveries SET sent_at = now() - interval '2 minutes', verify_at = now()");
  await drain(notifier);
  assert.deepEqual(await statusOf(notifier, queued.id), ["unconfirmed", "email:unconfirmed"]);
  assert.equal((await emailOf(notifier, queued.id)).last_error, "delivery never confirmed");
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.unconfirmed"]);
});

// --- Channels and fallback -------------------------------------------------------

test("each channel's message goes to that channel's address, in that channel's form", async () => {
  const notifier = testNotifier(db);
  await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["push"], template: "event_cancelled", data: { event_title: "Sunday basketball" } }));
  await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["sms"], template: "event_cancelled", data: { event_title: "Sunday basketball" } }));

  await drain(notifier);

  const byChannel = Object.fromEntries(notifier.provider.messages.map((m) => [m.channel, [m.to, m.subject, m.body]]));
  assert.deepEqual(byChannel.push, ["device-token-maya", "Cancelled: Sunday basketball", "Sunday basketball has been cancelled by the organizer."]);
  assert.deepEqual(byChannel.sms, ["+15551230001", null, "Pickup: Sunday basketball has been cancelled by the organizer."]);
});

test("when the e-mail bounces, the worker falls back to the next channel", async () => {
  const notifier = testNotifier(db);
  const queued = await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["email", "push"], fallbackAfterMs: 600_000 }));
  await drain(notifier);
  notifier.provider.settle("msg_1", "bounced");

  await makeDue(); // the receipt is "overdue": the worker asks, learns of the bounce, then sends the push
  await drain(notifier);

  assert.deepEqual(await statusOf(notifier, queued.id), ["pending", "email:bounced", "push:sent"]);
  notifier.provider.settle("msg_2", "delivered");
  await makeDue();
  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.delivered_via], ["delivered", "push"]);
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.delivered"]);
});

test("when a channel has not delivered in time, the next one is started as well", async () => {
  const notifier = testNotifier(db);
  const queued = await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["email", "sms"], fallbackAfterMs: 40 }));

  await drain(notifier);
  assert.deepEqual(await statusOf(notifier, queued.id), ["pending", "email:sent"], "not yet");

  await wait(60);
  await drain(notifier);

  assert.deepEqual(await statusOf(notifier, queued.id), ["pending", "email:sent", "sms:sent"]);
  assert.deepEqual(notifier.provider.messages.map((m) => m.channel), ["email", "sms"]);
});

test("a fallback that is no longer needed is never sent", async () => {
  const notifier = testNotifier(db, { rateLimits: { push: { perSecond: 0.001, burst: 1 } } });
  // Use up the push allowance, so the fallback push below has to wait in the queue.
  await notifier.limiters.push.acquire(1);
  const queued = await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["email", "push"], fallbackAfterMs: 0 }));
  await drain(notifier);
  assert.deepEqual(await statusOf(notifier, queued.id), ["pending", "email:sent", "push:queued"]);

  await notifier.store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });
  await notifier.limiters.push.refund(1);
  await drain(notifier);

  assert.deepEqual(await statusOf(notifier, queued.id), ["delivered", "email:delivered", "push:cancelled"]);
  assert.deepEqual(notifier.provider.messages.map((m) => m.channel), ["email"]);
});

test("a delivery whose address was suppressed while it waited is closed, and its token returned", async () => {
  const notifier = testNotifier(db, { rateLimits: { email: { perSecond: 0.001, burst: 1 } } });
  const queued = await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["email", "sms"] }));
  await notifier.store.addSuppression("email", "maya@example.com", "bounced elsewhere");

  await drain(notifier);

  assert.deepEqual(await statusOf(notifier, queued.id), ["pending", "email:suppressed", "sms:sent"]);
  assert.deepEqual(notifier.provider.messages.map((m) => m.channel), ["sms"]);
  assert.equal(await notifier.limiters.email.available(), 1, "nothing was sent, so nothing was spent");
});

// --- Digests ---------------------------------------------------------------------

const comment = (author: string, windowMs: number) =>
  newNotification({
    reference: `comment-by-${author.toLowerCase()}`,
    template: "comment_created",
    data: { author_name: author, event_title: "Sunday basketball", excerpt: `${author} says hi` },
    digest: { key: "comments:event:3", windowMs },
  });

test("notifications held for a digest go out as one message when the window closes", async () => {
  const notifier = testNotifier(db);
  const members = [];
  for (const author of ["Leo", "Sam", "Priya"]) members.push(await notifier.store.enqueue(comment(author, 40)));

  await drain(notifier);
  assert.equal(notifier.provider.sends, 0, "nothing goes out while the window is open");

  await wait(60);
  await drain(notifier);

  assert.deepEqual(notifier.provider.messages.map((m) => [m.to, m.subject]), [["maya@example.com", "3 updates on Sunday basketball"]]);
  assert.match(notifier.provider.messages[0]!.body, /^- Leo on Sunday basketball: Leo says hi\n- Sam .*\n- Priya .*$/);
  for (const member of members) assert.equal((await notifier.store.find(member.id))!.deliveries[0]!.status, "sent");
  assert.deepEqual(await eventTypes(), ["notification.sent", "notification.sent", "notification.sent"]);
});

test("a held notification with nothing to be digested with is sent as itself", async () => {
  const notifier = testNotifier(db);
  await notifier.store.enqueue(comment("Leo", 0));

  await drain(notifier);

  assert.deepEqual(notifier.provider.messages.map((m) => m.subject), ["New comment on Sunday basketball"]);
});

test("a bucket that fills up does not wait for its window", async () => {
  const notifier = testNotifier(db, { worker: { digestMaxItems: 2 } });
  await notifier.store.enqueue(comment("Leo", 600_000));
  await notifier.store.enqueue(comment("Sam", 600_000));

  await drain(notifier);

  assert.deepEqual(notifier.provider.messages.map((m) => m.subject), ["2 updates on Sunday basketball"]);
});

// --- Throttling ------------------------------------------------------------------

test("never has more work in flight than the configured concurrency", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 3, providerTimeoutMs: 1000 } });
  notifier.provider.latencyMs = 40; // long enough for the second pass to find the first still busy
  for (let i = 0; i < 8; i += 1) await notifier.store.enqueue(newNotification());

  assert.equal(await notifier.worker.tick(), 3);
  assert.equal(notifier.worker.active, 3);
  assert.equal(await notifier.worker.tick(), 0, "no free slots");

  await drain(notifier);
  assert.equal(notifier.provider.messages.length, 8);
});

test("the free slots are shared between channels, and the channels take turns going first", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 2 } });
  for (let i = 0; i < 4; i += 1) await notifier.store.enqueue(newNotification());
  for (let i = 0; i < 4; i += 1) await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["sms"] }));

  const firstPicks: string[] = [];
  for (let pass = 0; pass < 4; pass += 1) {
    const before = notifier.provider.messages.length;
    await notifier.worker.tick();
    await notifier.worker.idle();
    firstPicks.push(notifier.provider.messages[before]!.channel);
  }

  assert.ok(firstPicks.includes("email") && firstPicks.includes("sms"), `one channel did not hog the slots: ${firstPicks.join(", ")}`);
  assert.equal(notifier.provider.messages.length, 8);
});

test("claims only as many deliveries as the channel's rate limiter grants", async () => {
  const notifier = testNotifier(db, { rateLimits: { email: { perSecond: 0.001, burst: 2 } }, worker: { concurrency: 4 } });
  for (let i = 0; i < 5; i += 1) await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const { email } = (await notifier.store.stats()).channels;
  assert.deepEqual([email.sent, email.queued, email.sending], [2, 3, undefined], "the rest stay queued - not claimed and waiting");
});

test("each channel has its own allowance: an exhausted one does not hold up the others", async () => {
  const notifier = testNotifier(db, { rateLimits: { sms: { perSecond: 0.001, burst: 1 } } });
  for (let i = 0; i < 3; i += 1) await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["sms"] }));
  for (let i = 0; i < 3; i += 1) await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const sentOn = (channel: string) => notifier.provider.messages.filter((m) => m.channel === channel).length;
  assert.deepEqual([sentOn("sms"), sentOn("email")], [1, 3]);
});

test("two instances together stay within the one rate limit", async () => {
  const provider = new FakeProvider();
  const limits = { rateLimits: { email: { perSecond: 0.001, burst: 5 } }, worker: { concurrency: 4 } };
  const a = testNotifier(db, { instance: "a", ...limits }, { provider });
  const b = testNotifier(db, { instance: "b", ...limits }, { provider });
  for (let i = 0; i < 20; i += 1) await a.store.enqueue(newNotification());

  await Promise.all([drain(a), drain(b)]);

  assert.equal(provider.sends, 5, "the burst, once - not once per instance");
  assert.equal(new Set(provider.messages.map((m) => m.reference)).size, 5, "and no delivery was sent by both");
});

test("fairness reaches the provider: a quiet group is not stuck behind a busy one", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 2 } });
  for (let i = 0; i < 6; i += 1) await notifier.store.enqueue(newNotification({ group: "event:busy" }));
  const quiet = await notifier.store.enqueue(newNotification({ group: "event:quiet" }));

  await notifier.worker.tick();
  await notifier.worker.idle();

  assert.equal(notifier.provider.messages.length, 2);
  assert.equal(await emailStatus(notifier, quiet.id), "sent", "it went out in the very first pass");
});

test("the breaker opens after repeated failures, for every instance, and one trial closes it", async () => {
  const provider = new FakeProvider();
  const settings = { worker: { concurrency: 1, maxAttempts: 10 }, breaker: { failureThreshold: 2, cooldownMs: 60 } };
  const a = testNotifier(db, { instance: "a", ...settings }, { provider });
  const b = testNotifier(db, { instance: "b", ...settings }, { provider });
  provider.script = ["refuse", "refuse"];
  await a.store.enqueue(newNotification());
  await a.store.enqueue(newNotification());

  await drain(a);

  assert.equal((await b.breakers.email.snapshot()).state, "open");
  assert.equal(await b.worker.tick(), 0, "the other instance holds off too");
  assert.equal(provider.sends, 2, "the queue is not burned through while the provider is down");

  await wait(70);
  const [first, second] = await Promise.all([a.worker.tick(), b.worker.tick()]);
  assert.equal(first + second, 1, "exactly one trial between them");
  await Promise.all([a.worker.idle(), b.worker.idle()]);
  assert.equal((await a.breakers.email.snapshot()).state, "closed");

  await Promise.all([drain(a), drain(b)]);
  assert.equal(provider.messages.length, 2);
});

test("each channel has its own breaker: a broken SMS gateway does not stop e-mail", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 1, maxAttempts: 10 }, breaker: { failureThreshold: 1, cooldownMs: 60_000 } });
  notifier.provider.script = ["refuse"];
  await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["sms"] }));
  await drain(notifier);
  assert.equal((await notifier.breakers.sms.snapshot()).state, "open");

  const email = await notifier.store.enqueue(newNotification());
  await drain(notifier);

  assert.equal((await notifier.breakers.email.snapshot()).state, "closed");
  assert.equal(await emailStatus(notifier, email.id), "sent");
});

test("a trial send that is rate limited hands the trial back instead of stalling everyone", async () => {
  const provider = new FakeProvider();
  const settings = { worker: { concurrency: 1, maxAttempts: 10 }, breaker: { failureThreshold: 1, cooldownMs: 30, trialTimeoutMs: 60_000 } };
  const a = testNotifier(db, { instance: "a", ...settings }, { provider });
  const b = testNotifier(db, { instance: "b", ...settings }, { provider });
  provider.script = ["refuse", { rateLimited: 20 }];
  await a.store.enqueue(newNotification());

  await drain(a); // the refusal opens the breaker
  await wait(40);
  await drain(a); // the trial goes out and comes back 429
  assert.equal(provider.sends, 2);

  // With a 60s trial timeout, only a trial that was handed back can be taken by the other instance.
  await wait(30);
  await drain(b);
  assert.equal((await b.breakers.email.snapshot()).state, "closed");
  assert.equal(provider.messages.length, 1);
});

// --- Adaptive sending ------------------------------------------------------------

const adaptive = { adaptive: { enabled: true } };
const rateOf = async (notifier: TestNotifier, channel: "email" | "push" | "sms" = "email") => (await notifier.limiters[channel].state()).rate;

test("being rate limited lowers the shared rate, for every instance", async () => {
  const provider = new FakeProvider();
  const a = testNotifier(db, { instance: "a", ...adaptive, rateLimits: { email: { perSecond: 100, burst: 100 } } }, { provider });
  const b = testNotifier(db, { instance: "b", ...adaptive, rateLimits: { email: { perSecond: 100, burst: 100 } } }, { provider });
  provider.script = [{ rateLimited: 10 }];
  await a.store.enqueue(newNotification());

  await a.worker.tick();
  await a.worker.idle();
  await a.worker.tick(); // the next pass looks at how the last sends went

  assert.equal(await rateOf(b), 50, "halved (backoffFactor 0.5 in the test config), and b sees it too");
  const state = await b.limiters.email.state();
  assert.deepEqual([state.adjustedBy, state.adjustment], ["a", "the provider rate limited us 1 time(s)"]);
  assert.equal(await rateOf(a, "sms"), 10_000, "other channels are left alone");
});

test("the same trouble is not punished twice", async () => {
  const notifier = testNotifier(db, { ...adaptive, rateLimits: { email: { perSecond: 100, burst: 100 } } });
  notifier.provider.script = [{ rateLimited: 10 }];
  await notifier.store.enqueue(newNotification());
  await notifier.worker.tick();
  await notifier.worker.idle();

  for (let pass = 0; pass < 4; pass += 1) await notifier.worker.tick();

  assert.equal(await rateOf(notifier), 50, "one 429, one cut");
});

test("a struggling provider has the rate eased and fewer sends kept in flight", async () => {
  const notifier = testNotifier(db, { ...adaptive, worker: { concurrency: 4, maxAttempts: 10, providerTimeoutMs: 1000 }, rateLimits: { email: { perSecond: 100, burst: 100 } } });
  notifier.provider.latencyMs = 250; // the test config's target is 100ms
  for (let i = 0; i < 4; i += 1) await notifier.store.enqueue(newNotification());

  await notifier.worker.tick();
  await notifier.worker.idle();
  await notifier.worker.tick();

  assert.equal(await rateOf(notifier), 80);
  assert.match((await notifier.limiters.email.state()).adjustment ?? "", /^the provider is struggling \(p95 2\d\dms\)$/);
  assert.equal(notifier.worker.laneStats().email.limit, 3, "down from 4");
});

test("the in-flight limit is respected: a lane that is full does not claim more", async () => {
  const notifier = testNotifier(db, { ...adaptive, worker: { concurrency: 4, providerTimeoutMs: 1000 }, rateLimits: { email: { perSecond: 100, burst: 100 } } });
  notifier.provider.latencyMs = 250;
  for (let i = 0; i < 12; i += 1) await notifier.store.enqueue(newNotification());
  await notifier.worker.tick();
  await notifier.worker.idle();
  await notifier.worker.tick(); // limit drops to 3, and this pass already claims under it
  assert.equal(notifier.worker.laneStats().email.in_flight, 3);

  assert.equal(await notifier.worker.tick(), 0, "three out, limit three");
  assert.ok(notifier.worker.laneStats().email.laneFull >= 1, "and it noted that the limit was what held it back");
  await notifier.worker.idle();
});

test("once the provider is healthy again the rate climbs back, step by step, to the ceiling", async () => {
  const notifier = testNotifier(db, { ...adaptive, worker: { concurrency: 4 }, rateLimits: { email: { perSecond: 40, burst: 3 } } });
  await notifier.limiters.email.adjust(0, "test", () => ({ rate: 10, reason: "an earlier bad patch" }));
  for (let i = 0; i < 40; i += 1) await notifier.store.enqueue(newNotification());

  const seen = new Set<number>();
  for (let pass = 0; pass < 60 && (await rateOf(notifier)) < 40; pass += 1) {
    await notifier.worker.tick();
    await notifier.worker.idle();
    seen.add(await rateOf(notifier));
    await wait(15);
  }

  assert.deepEqual([...seen].sort((x, y) => x - y), [10, 20, 30, 40], "a quarter of the ceiling at a time (recoveryFraction 0.25)");
});

test("a healthy provider with nothing waiting on the rate is left alone", async () => {
  const notifier = testNotifier(db, { ...adaptive, rateLimits: { email: { perSecond: 100, burst: 100 } } });
  await notifier.limiters.email.adjust(0, "test", () => ({ rate: 50, reason: "an earlier bad patch" }));
  for (let i = 0; i < 6; i += 1) await notifier.store.enqueue(newNotification());

  await drain(notifier);
  await notifier.worker.tick();

  assert.equal(await rateOf(notifier), 50, "plenty of tokens: no evidence that more would be used");
});

test("after the breaker closes, sending restarts slowly", async () => {
  const notifier = testNotifier(db, {
    ...adaptive,
    worker: { concurrency: 1, maxAttempts: 10 },
    breaker: { failureThreshold: 1, cooldownMs: 30 },
    rateLimits: { email: { perSecond: 100, burst: 100 } },
  });
  notifier.provider.script = ["refuse"];
  await notifier.store.enqueue(newNotification());
  await drain(notifier);
  assert.equal((await notifier.breakers.email.snapshot()).state, "open");

  await wait(40);
  await drain(notifier); // the trial succeeds and closes the breaker
  for (let i = 0; i < 50 && (await rateOf(notifier)) === 100; i += 1) await wait(5); // the slow start is written just after

  assert.equal((await notifier.breakers.email.snapshot()).state, "closed");
  assert.equal(await rateOf(notifier), 25, "a quarter of the ceiling (slowStartFraction 0.25)");
  assert.equal((await notifier.limiters.email.state()).adjustment, "slow start after the circuit breaker closed");
});

test("with adaptive rates off, the rate never moves", async () => {
  const notifier = testNotifier(db, { rateLimits: { email: { perSecond: 100, burst: 100 } } });
  notifier.provider.script = [{ rateLimited: 10 }];
  await notifier.store.enqueue(newNotification());

  await notifier.worker.tick();
  await notifier.worker.idle();
  await notifier.worker.tick();

  assert.equal(await rateOf(notifier), 100);
  assert.equal(notifier.worker.laneStats().email.rateLimited, 1, "it is still measured, just not acted on");
});

// --- Housekeeping ----------------------------------------------------------------

test("maintain purges old finished notifications, on one instance per interval", async () => {
  const provider = new FakeProvider();
  const a = testNotifier(db, { instance: "a" }, { provider });
  const b = testNotifier(db, { instance: "b" }, { provider });
  const old = await a.store.enqueue(newNotification());
  await drain(a);
  await a.store.applyOutcome({ status: "delivered", providerMessageId: "msg_1" });
  await db.pool.query("UPDATE webhook_events SET delivered_at = now()");
  await db.pool.query("UPDATE notifications SET updated_at = now() - interval '30 days'");

  const ran = await Promise.all([a.worker.maintain(), b.worker.maintain()]);

  assert.deepEqual(ran.filter(Boolean).length, 1, "one of them did the work");
  assert.equal(await a.store.find(old.id), null);
  const { purge } = (await a.store.stats()).maintenance;
  const result = purge!.last_result as { notifications: number; by: string };
  assert.equal(result.notifications, 1);
  assert.ok(["a", "b"].includes(result.by));
});

// --- The loop --------------------------------------------------------------------

test("the running loop picks up work when nudged and stops cleanly", async () => {
  const notifier = testNotifier(db, { worker: { pollMs: 60_000 } });
  notifier.worker.start();
  await wait(20); // let the loop reach its long sleep

  const queued = await notifier.store.enqueue(newNotification());
  notifier.worker.nudge();
  for (let i = 0; i < 100 && (await emailStatus(notifier, queued.id)) !== "sent"; i += 1) await wait(5);
  await notifier.worker.stop();

  assert.equal(await emailStatus(notifier, queued.id), "sent");
});

test("the running loop wakes itself when the rate limiter has a token again", async () => {
  const notifier = testNotifier(db, { rateLimits: { email: { perSecond: 20, burst: 1 } }, worker: { pollMs: 60_000 } });
  for (let i = 0; i < 3; i += 1) await notifier.store.enqueue(newNotification());

  notifier.worker.start();
  for (let i = 0; i < 200 && notifier.provider.messages.length < 3; i += 1) await wait(5);
  await notifier.worker.stop();

  assert.equal(notifier.provider.messages.length, 3, "without waiting for the 60s poll");
});

test("the running loop escalates on its own when a fallback falls due", async () => {
  const notifier = testNotifier(db, { worker: { pollMs: 25 } });
  await notifier.store.enqueue(newNotification({ recipient: maya, channels: ["email", "push"], fallbackAfterMs: 30 }));

  notifier.worker.start();
  for (let i = 0; i < 200 && notifier.provider.messages.length < 2; i += 1) await wait(5);
  await notifier.worker.stop();

  assert.deepEqual(notifier.provider.messages.map((m) => m.channel), ["email", "push"]);
});
