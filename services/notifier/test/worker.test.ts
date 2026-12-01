import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createTestDatabase, drain, newNotification, testNotifier, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(() => db.reset());
after(() => db.drop());

const webhookTypes = async () => (await db.pool.query("SELECT type FROM webhook_events ORDER BY created_at")).rows.map((row) => row.type);

test("delivers a queued notification and records the outcome", async () => {
  const notifier = testNotifier(db);
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = await notifier.store.find(queued.id);
  assert.equal(stored?.status, "sent");
  assert.equal(stored?.attempts, 1);
  assert.match(stored?.provider_message_id ?? "", /^msg_/);
  assert.deepEqual(notifier.provider.outbox().map((email) => [email.to, email.subject]), [["maya@example.com", "Sam joined Sunday basketball"]]);
  assert.deepEqual(await webhookTypes(), ["notification.sent"]);
});

test("a refused send is retried until it goes through", async () => {
  const rolls = [0, 0, 0, 0, 0.9, 0]; // refuse, refuse, accept (each send rolls twice: outcome, latency)
  const notifier = testNotifier(db, { chaos: { failureRate: 0.5 }, worker: { maxAttempts: 5 } });
  notifier.provider.random = () => rolls.shift() ?? 0.9;
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = await notifier.store.find(queued.id);
  assert.equal(stored?.status, "sent");
  assert.equal(stored?.attempts, 3);
  assert.equal(notifier.provider.outbox().length, 1);
});

test("a notification that keeps failing is marked failed after maxAttempts, with a webhook", async () => {
  const notifier = testNotifier(db, { chaos: { failureRate: 1 }, worker: { maxAttempts: 3 } });
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = await notifier.store.find(queued.id);
  assert.equal(stored?.status, "failed");
  assert.equal(stored?.attempts, 3);
  assert.equal(stored?.last_error, "Provider answered 503");
  assert.equal(notifier.provider.outbox().length, 0);
  assert.deepEqual(await webhookTypes(), ["notification.failed"]);
});

test("a retry is not attempted before its backoff has passed", async () => {
  const notifier = testNotifier(db, { chaos: { failureRate: 1 }, worker: { backoffBaseMs: 60_000, backoffCapMs: 60_000 } }, { random: () => 0.5 });
  const queued = await notifier.store.enqueue(newNotification());

  assert.equal(await drain(notifier), 1, "one attempt, then nothing is due");

  const stored = await notifier.store.find(queued.id);
  assert.equal(stored?.status, "queued");
  const waitMs = stored!.next_attempt_at.getTime() - stored!.updated_at.getTime();
  assert.ok(Math.abs(waitMs - 30_000) < 1000, `expected ~30s of backoff, got ${waitMs}ms`);
});

// Documents a known limitation rather than a feature: see "Known limitations" in the README.
test("KNOWN LIMITATION: a send that times out after delivering is delivered again on retry", async () => {
  const rolls = [0, 0, 0.9, 0]; // ghost (delivered, never answers), then accept
  const notifier = testNotifier(db, { chaos: { ghostRate: 0.5 } });
  notifier.provider.random = () => rolls.shift() ?? 0.9;
  const queued = await notifier.store.enqueue(newNotification());

  await drain(notifier);

  const stored = await notifier.store.find(queued.id);
  assert.equal(stored?.status, "sent");
  assert.equal(stored?.attempts, 2);
  assert.equal(notifier.provider.outbox().length, 2, "the user received the same e-mail twice");
});

test("never has more sends in flight than the configured concurrency", async () => {
  const notifier = testNotifier(db, { worker: { concurrency: 3, providerTimeoutMs: 1000 }, chaos: { minLatencyMs: 20, maxLatencyMs: 20 } });
  for (let i = 0; i < 8; i += 1) await notifier.store.enqueue(newNotification());

  let peak = 0;
  for (let round = 0; round < 20; round += 1) {
    const claimed = await notifier.worker.tick();
    peak = Math.max(peak, notifier.worker.active);
    if (claimed === 0 && notifier.worker.active === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await notifier.worker.idle();

  assert.equal(peak, 3);
  assert.equal(notifier.provider.outbox().length, 8);
});

test("the rate limit spaces sends out", async () => {
  const notifier = testNotifier(db, { rateLimit: { perSecond: 50, burst: 1 }, worker: { concurrency: 4, providerTimeoutMs: 1000 } });
  for (let i = 0; i < 4; i += 1) await notifier.store.enqueue(newNotification());

  const startedAt = performance.now();
  await drain(notifier);

  // 4 sends at 50/s with a burst of 1: the last one cannot start before ~60ms.
  assert.ok(performance.now() - startedAt >= 55, "sends were not throttled");
  assert.equal(notifier.provider.outbox().length, 4);
});

test("the breaker opens after repeated failures and stops claiming until the cooldown passes", async () => {
  const notifier = testNotifier(db, {
    chaos: { failureRate: 1 },
    worker: { concurrency: 1, maxAttempts: 10 },
    breaker: { failureThreshold: 2, cooldownMs: 60 },
  });
  await notifier.store.enqueue(newNotification());

  await drain(notifier);

  assert.equal(notifier.breaker.state, "open");
  assert.equal((await notifier.store.stats()).queued, 1, "left in the queue, not burned through its attempts");
  assert.equal(await notifier.worker.tick(), 0, "nothing is claimed while open");

  notifier.provider.chaos.failureRate = 0;
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(notifier.breaker.state, "half_open");
  await drain(notifier);

  assert.equal(notifier.breaker.state, "closed");
  assert.equal(notifier.provider.outbox().length, 1);
});

test("the running loop picks up work when nudged and stops cleanly", async () => {
  const notifier = testNotifier(db, { worker: { pollMs: 60_000 } });
  notifier.worker.start();
  await new Promise((resolve) => setTimeout(resolve, 20)); // let the loop reach its long sleep

  const queued = await notifier.store.enqueue(newNotification());
  notifier.worker.nudge();
  for (let i = 0; i < 100 && (await notifier.store.find(queued.id))?.status !== "sent"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await notifier.worker.stop();

  assert.equal((await notifier.store.find(queued.id))?.status, "sent");
});

test("stopping hands back notifications that were still waiting for a rate-limit token", async () => {
  const notifier = testNotifier(db, { rateLimit: { perSecond: 0.001, burst: 1 }, worker: { concurrency: 2, pollMs: 60_000 } });
  await notifier.store.enqueue(newNotification());
  const waiting = await notifier.store.enqueue(newNotification());

  notifier.worker.start();
  for (let i = 0; i < 100 && notifier.provider.outbox().length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await notifier.worker.stop();

  const stored = await notifier.store.find(waiting.id);
  assert.equal(stored?.status, "queued");
  assert.equal(stored?.attempts, 0, "the unused attempt was refunded");
  assert.equal(notifier.provider.outbox().length, 1);
});
