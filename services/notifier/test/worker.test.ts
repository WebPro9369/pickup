import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createTestDatabase, drain, FakeProvider, newNotification, testNotifier, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(() => db.reset());
after(() => db.drop());

const eventTypes = async () => (await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at")).rows.map((row) => row.type);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const makeDue = () => db.pool.query("UPDATE notifications SET verify_at = now() WHERE verify_at IS NOT NULL");

// --- Sending -----------------------------------------------------------------

test("sends a queued notification, tagging it with our id so it can be found again", async () => {
  const notifier = testNotifier(db);
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts, stored.provider_message_id], ["sent", 1, "msg_1"]);
  assert.deepEqual(notifier.provider.messages.map((m) => [m.to, m.subject, m.reference]), [["maya@example.com", "Sam joined Sunday basketball", queued.id]]);
  assert.deepEqual(await eventTypes(), ["notification.sent"]);
});

test("a temporary failure is retried until it goes through", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 5 } });
  notifier.provider.script = ["refuse", "refuse", "accept"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts], ["sent", 3]);
  assert.equal(notifier.provider.messages.length, 1);
});

test("a notification that keeps failing is marked failed after maxAttempts", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 3 } });
  notifier.provider.script = ["refuse", "refuse", "refuse", "refuse"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts, stored.last_error], ["failed", 3, "provider answered 503"]);
  assert.equal(notifier.provider.sends, 3);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

test("a retry is not attempted before its backoff has passed", async () => {
  const notifier = testNotifier(db, { worker: { backoffBaseMs: 60_000, backoffCapMs: 60_000 } }, { random: () => 0.5 });
  notifier.provider.script = ["refuse"];
  const queued = await notifier.store.enqueue(newNotification());

  assert.equal(await drain(notifier), 1, "one attempt, then nothing is due");

  const stored = (await notifier.store.find(queued.id))!;
  const waitMs = stored.next_attempt_at.getTime() - stored.updated_at.getTime();
  assert.ok(Math.abs(waitMs - 30_000) < 1000, `expected ~30s of backoff, got ${waitMs}ms`);
});

test("a permanent rejection fails at once, without retries and without alarming the breaker", async () => {
  const notifier = testNotifier(db, { breaker: { failureThreshold: 1 } });
  notifier.provider.script = ["reject"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts], ["failed", 1]);
  assert.match(stored.last_error ?? "", /invalid_recipient/);
  assert.equal(notifier.provider.sends, 1);
  assert.equal((await notifier.breaker.snapshot()).state, "closed");
});

test("being rate limited pauses all sending and is not held against the e-mail", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 1 }, breaker: { failureThreshold: 1 } });
  notifier.provider.script = [{ rateLimited: 60 }];
  const queued = await notifier.store.enqueue(newNotification());
  const other = await notifier.store.enqueue(newNotification());

  await notifier.worker.tick();
  await notifier.worker.idle();

  // Both were claimed together; the second went out before the first came back with the 429.
  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts, stored.last_error], ["queued", 0, "provider says we are sending too fast"]);
  assert.equal((await notifier.store.find(other.id))?.status, "sent");
  assert.equal((await notifier.breaker.snapshot()).state, "closed", "a 429 says nothing about the provider's health");

  assert.equal(await notifier.limiter.available(), 0);
  assert.equal(await notifier.worker.tick(), 0, "nobody sends while the penalty lasts");

  await wait(80);
  await drain(notifier);
  assert.equal((await notifier.store.find(queued.id))?.status, "sent", "even with maxAttempts 1: the refused try did not count");
});

// --- Unknown outcomes ----------------------------------------------------------

test("a send that timed out is NOT retried; the provider is asked, and it had accepted it", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["ghost"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts, stored.provider_message_id], ["sent", 1, "msg_1"]);
  assert.equal(notifier.provider.sends, 1, "sent once");
  assert.equal(notifier.provider.messages.length, 1, "and the user gets one e-mail");
  assert.deepEqual(await eventTypes(), ["notification.sent"]);
});

test("a send that timed out without being accepted is retried once the provider confirms it has nothing", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["lost", "accept"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.attempts], ["sent", 2]);
  assert.equal(notifier.provider.messages.length, 1);
});

test("'not found' is not trusted until the provider's search has had time to catch up", async () => {
  const notifier = testNotifier(db, { worker: { lookupSlaMs: 60_000 } });
  notifier.provider.script = ["ghost"];
  notifier.provider.searchable = false; // accepted, but not in the search index yet
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);
  assert.equal((await notifier.store.find(queued.id))?.status, "verifying", "parked until the lookup can be trusted");

  // Asked too early: nothing found, and that proves nothing.
  await makeDue();
  await drain(notifier);
  const stored = (await notifier.store.find(queued.id))!;
  assert.equal(stored.status, "verifying");
  assert.ok(stored.verify_at!.getTime() - Date.now() > 50_000, "rescheduled for when the wait is over");
  assert.equal(notifier.provider.sends, 1, "and above all, not sent again");

  // The index catches up.
  notifier.provider.searchable = true;
  await makeDue();
  await drain(notifier);
  assert.equal((await notifier.store.find(queued.id))?.status, "sent");
  assert.equal(notifier.provider.messages.length, 1);
});

test("a send interrupted by a crash is looked up, not blindly re-sent", async () => {
  const provider = new FakeProvider();
  const crashed = testNotifier(db, { instance: "crashed", worker: { leaseMs: 0 } }, { provider });
  const queued = await crashed.store.enqueue(newNotification());
  // The crashed instance claimed the row and got the e-mail out, but died before recording it.
  const [claimed] = await crashed.store.claim("crashed", 1, 0);
  await provider.send({ to: "maya@example.com", subject: claimed!.subject, body: claimed!.body, reference: claimed!.id });

  const survivor = testNotifier(db, { instance: "survivor" }, { provider });
  await drain(survivor);

  const stored = (await survivor.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.provider_message_id], ["sent", "msg_1"]);
  assert.equal(provider.messages.length, 1, "one e-mail, despite the crash");
});

test("if the provider cannot be asked, the question is put again later", async () => {
  const notifier = testNotifier(db);
  notifier.provider.script = ["ghost"];
  notifier.provider.lookupsFail = true;
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);
  assert.equal((await notifier.store.find(queued.id))?.status, "verifying");
  assert.equal(notifier.provider.sends, 1);

  notifier.provider.lookupsFail = false;
  await makeDue();
  await drain(notifier);
  assert.equal((await notifier.store.find(queued.id))?.status, "sent");
});

test("a timeout that exhausts the attempts fails only after the provider confirms nothing was sent", async () => {
  const notifier = testNotifier(db, { worker: { maxAttempts: 1 } });
  notifier.provider.script = ["lost"];
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.last_error], ["failed", "provider never received it"]);
  assert.deepEqual(await eventTypes(), ["notification.failed"]);
});

// --- Delivery confirmation -------------------------------------------------------

test("when a receipt is overdue the worker asks, and records delivery or bounce", async () => {
  const notifier = testNotifier(db, { worker: { receiptTimeoutMs: 0 } });
  const delivered = await notifier.store.enqueue(newNotification());
  const bounced = await notifier.store.enqueue(newNotification());
  await notifier.worker.tick();
  await notifier.worker.idle();
  notifier.provider.settle("msg_1", "delivered");
  notifier.provider.settle("msg_2", "bounced");

  await drain(notifier);

  const first = (await notifier.store.find(delivered.id))!;
  const second = (await notifier.store.find(bounced.id))!;
  assert.deepEqual([first.status, first.delivered_at?.toISOString()], ["delivered", "2026-01-01T10:00:00.000Z"]);
  assert.deepEqual([second.status, second.last_error], ["bounced", "mailbox does not exist"]);
  assert.deepEqual((await eventTypes()).sort(), ["notification.bounced", "notification.delivered", "notification.sent", "notification.sent"]);
});

test("a message still in transit is checked again later, and eventually left as sent", async () => {
  const notifier = testNotifier(db, { worker: { receiptTimeoutMs: 0, receiptGiveUpMs: 60_000, backoffCapMs: 30_000 } });
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier, 3).catch(() => {}); // sent, checked, still "accepted" at the provider
  let stored = (await notifier.store.find(queued.id))!;
  assert.equal(stored.status, "sent");
  assert.ok(stored.verify_at !== null, "another check is scheduled");

  await db.pool.query("UPDATE notifications SET sent_at = now() - interval '2 minutes', verify_at = now()");
  await drain(notifier);
  stored = (await notifier.store.find(queued.id))!;
  assert.deepEqual([stored.status, stored.verify_at, stored.last_error], ["sent", null, "delivery never confirmed"]);
});

// --- Throttling ------------------------------------------------------------------

test("never has more work in flight than the configured concurrency", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 3 } });
  for (let i = 0; i < 8; i += 1) await notifier.store.enqueue(newNotification());

  assert.equal(await notifier.worker.tick(), 3);
  assert.equal(notifier.worker.active, 3);
  assert.equal(await notifier.worker.tick(), 0, "no free slots");

  await drain(notifier);
  assert.equal(notifier.provider.messages.length, 8);
});

test("claims only as many notifications as the rate limiter grants", async () => {
  const notifier = testNotifier(db, { rateLimit: { perSecond: 0.001, burst: 2 }, worker: { concurrency: 4 } });
  for (let i = 0; i < 5; i += 1) await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stats = await notifier.store.stats();
  assert.deepEqual([stats.sent, stats.queued, stats.sending], [2, 3, 0], "the rest stay queued - not claimed and waiting");
});

test("two instances together stay within the one rate limit", async () => {
  const provider = new FakeProvider();
  const limits = { rateLimit: { perSecond: 0.001, burst: 5 }, worker: { concurrency: 4 } };
  const a = testNotifier(db, { instance: "a", ...limits }, { provider });
  const b = testNotifier(db, { instance: "b", ...limits }, { provider });
  for (let i = 0; i < 20; i += 1) await a.store.enqueue(newNotification());

  await Promise.all([drain(a), drain(b)]);

  assert.equal(provider.sends, 5, "the burst, once - not once per instance");
  assert.equal(new Set(provider.messages.map((m) => m.reference)).size, 5, "and no notification was sent by both");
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

  assert.equal((await b.breaker.snapshot()).state, "open");
  assert.equal(await b.worker.tick(), 0, "the other instance holds off too");
  assert.equal(provider.sends, 2, "the queue is not burned through while the provider is down");

  await wait(70);
  const [first, second] = await Promise.all([a.worker.tick(), b.worker.tick()]);
  assert.equal(first + second, 1, "exactly one trial between them");
  await Promise.all([a.worker.idle(), b.worker.idle()]);
  assert.equal((await a.breaker.snapshot()).state, "closed");

  await Promise.all([drain(a), drain(b)]);
  assert.equal(provider.messages.length, 2);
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
  assert.equal((await b.breaker.snapshot()).state, "closed");
  assert.equal(provider.messages.length, 1);
});

// --- The loop --------------------------------------------------------------------

test("the running loop picks up work when nudged and stops cleanly", async () => {
  const notifier = testNotifier(db, { worker: { pollMs: 60_000 } });
  notifier.worker.start();
  await wait(20); // let the loop reach its long sleep

  const queued = await notifier.store.enqueue(newNotification());
  notifier.worker.nudge();
  for (let i = 0; i < 100 && (await notifier.store.find(queued.id))?.status !== "sent"; i += 1) await wait(5);
  await notifier.worker.stop();

  assert.equal((await notifier.store.find(queued.id))?.status, "sent");
});

test("the running loop wakes itself when the rate limiter has a token again", async () => {
  const notifier = testNotifier(db, { rateLimit: { perSecond: 20, burst: 1 }, worker: { pollMs: 60_000 } });
  for (let i = 0; i < 3; i += 1) await notifier.store.enqueue(newNotification());

  notifier.worker.start();
  for (let i = 0; i < 200 && notifier.provider.messages.length < 3; i += 1) await wait(5);
  await notifier.worker.stop();

  assert.equal(notifier.provider.messages.length, 3, "without waiting for the 60s poll");
});
