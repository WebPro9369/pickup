import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { SharedCircuitBreaker, type BreakerState } from "../src/circuitBreaker.ts";
import { SharedRateLimiter } from "../src/rateLimiter.ts";
import { createTestDatabase, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(() => db.reset());
after(() => db.drop());

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Rate limiter ------------------------------------------------------------

const limiter = (options = { perSecond: 20, burst: 3 }) => new SharedRateLimiter(db.pool, "provider", options);

test("rate limiter: grants up to the burst, then says how long to wait", async () => {
  const bucket = limiter({ perSecond: 20, burst: 3 });

  assert.deepEqual(await bucket.acquire(2), { granted: 2, retryInMs: 0 });

  const partial = await bucket.acquire(5);
  assert.equal(partial.granted, 1, "only one token was left");
  assert.ok(partial.retryInMs > 0 && partial.retryInMs <= 50, `next token at 20/s is at most 50ms away, got ${partial.retryInMs}`);

  assert.equal((await bucket.acquire(1)).granted, 0);
});

test("rate limiter: refills over time, never beyond the burst", async () => {
  const bucket = limiter({ perSecond: 50, burst: 2 });
  await bucket.acquire(2);

  await wait(60); // 3 tokens' worth at 50/s
  assert.equal(await bucket.available(), 2);
  assert.equal((await bucket.acquire(5)).granted, 2);
});

test("rate limiter: two instances draw from one allowance", async () => {
  const [a, b] = [limiter({ perSecond: 0.001, burst: 5 }), limiter({ perSecond: 0.001, burst: 5 })];

  const grants = await Promise.all([a.acquire(4), b.acquire(4), a.acquire(4), b.acquire(4)]);

  assert.equal(grants.reduce((total, grant) => total + grant.granted, 0), 5, "together they got the burst, not a burst each");
});

test("rate limiter: unused tokens can be given back", async () => {
  const bucket = limiter({ perSecond: 0.001, burst: 3 });
  await bucket.acquire(3);

  await bucket.refund(2);
  assert.equal((await bucket.acquire(3)).granted, 2);

  await bucket.refund(10);
  assert.equal(await bucket.available(), 3, "a refund cannot overfill the bucket");
});

test("rate limiter: a penalty blocks every instance and empties the bucket", async () => {
  const [a, b] = [limiter({ perSecond: 100, burst: 10 }), limiter({ perSecond: 100, burst: 10 })];

  await a.penalize(80);

  const blocked = await b.acquire(1);
  assert.equal(blocked.granted, 0);
  assert.ok(blocked.retryInMs > 0 && blocked.retryInMs <= 80);
  assert.equal(await b.available(), 0);

  await wait(100);
  const after = await b.acquire(10);
  assert.ok(after.granted >= 1 && after.granted < 10, `starts from empty, not from a full bucket (got ${after.granted})`);
});

test("rate limiter: overlapping penalties do not add up, even with an acquire in between", async () => {
  const [a, b] = [limiter({ perSecond: 100, burst: 10 }), limiter({ perSecond: 100, burst: 10 })];

  await a.penalize(80);
  assert.equal((await b.acquire(1)).granted, 0); // a refused acquire must not disturb the block
  await b.penalize(80);

  const blocked = await a.acquire(1);
  assert.ok(blocked.retryInMs <= 80, `blocked for one penalty, not two (got ${blocked.retryInMs}ms)`);

  await wait(100);
  assert.ok((await a.acquire(10)).granted >= 1, "sending resumes when the block ends");
});

test("rate limiter: a refused acquire leaves the bucket exactly as it was", async () => {
  const bucket = limiter({ perSecond: 0.001, burst: 2 });
  await bucket.acquire(2);
  const before = (await db.pool.query("SELECT tokens, refilled_at FROM rate_limits")).rows[0];

  assert.equal((await bucket.acquire(1)).granted, 0);

  assert.deepEqual((await db.pool.query("SELECT tokens, refilled_at FROM rate_limits")).rows[0], before);
});

test("rate limiter: the rate starts at the ceiling and can be adjusted, for every instance", async () => {
  const [a, b] = [limiter({ perSecond: 10, burst: 5 }), limiter({ perSecond: 10, burst: 5 })];
  const before = await a.state();
  assert.deepEqual([before.rate, before.ceiling, before.adjustedAt, before.adjustment], [10, 10, null, null]);

  const change = await a.adjust(0, "instance-a", (current) => ({ rate: current * 0.5, reason: "the provider rate limited us" }));

  assert.deepEqual(change, { previous: 10, rate: 5, reason: "the provider rate limited us" });
  const seenByB = await b.state();
  assert.deepEqual([seenByB.rate, seenByB.adjustedBy, seenByB.adjustment], [5, "instance-a", "the provider rate limited us"]);
  assert.ok(seenByB.adjustedAt instanceof Date);
});

test("rate limiter: a lowered rate really does slow the refill", async () => {
  const bucket = limiter({ perSecond: 200, burst: 1 });
  await bucket.adjust(0, "a", () => ({ rate: 20, reason: "test" }));
  await bucket.acquire(1);

  const refused = await bucket.acquire(1);
  assert.equal(refused.granted, 0);
  assert.ok(refused.retryInMs > 30 && refused.retryInMs <= 50, `at 20/s the next token is ~50ms away, not 5ms (got ${refused.retryInMs}ms)`);
});

test("rate limiter: changing the rate does not re-price time that has already passed", async () => {
  const bucket = limiter({ perSecond: 100, burst: 10 });
  await bucket.acquire(10);
  await wait(50); // ~5 tokens earned at 100/s

  await bucket.adjust(0, "a", () => ({ rate: 1, reason: "test" }));

  const available = await bucket.available();
  assert.ok(available >= 4 && available <= 8, `the tokens earned at the old rate are kept (got ${available})`);
});

test("rate limiter: the rate is adjusted at most once per interval, across instances", async () => {
  const [a, b] = [limiter({ perSecond: 10, burst: 5 }), limiter({ perSecond: 10, burst: 5 })];
  const halve = (current: number) => ({ rate: current / 2, reason: "test" });

  const changes = await Promise.all([a.adjust(60_000, "a", halve), b.adjust(60_000, "b", halve), a.adjust(60_000, "a", halve)]);

  assert.equal(changes.filter(Boolean).length, 1, "one of them got to decide");
  assert.equal((await a.state()).rate, 5, "halved once, not three times");
  assert.equal(await b.adjust(60_000, "b", halve), null, "and not again within the interval");
});

test("rate limiter: a decision to leave the rate alone does not use up the turn", async () => {
  const [a, b] = [limiter({ perSecond: 10, burst: 5 }), limiter({ perSecond: 10, burst: 5 })];

  assert.equal(await a.adjust(60_000, "a", () => null), null);
  assert.equal(await a.adjust(60_000, "a", (current) => ({ rate: current, reason: "no change" })), null);

  assert.ok(await b.adjust(60_000, "b", (current) => ({ rate: current - 1, reason: "b saw trouble" })), "another instance can still act");
});

test("rate limiter: an adjustment cannot push the rate above the ceiling", async () => {
  const bucket = limiter({ perSecond: 10, burst: 5 });
  await bucket.adjust(0, "a", () => ({ rate: 4, reason: "down" }));

  const change = await bucket.adjust(0, "a", () => ({ rate: 99, reason: "up" }));

  assert.equal(change?.rate, 10);
  assert.equal((await bucket.state()).rate, 10);
});

test("rate limiter: slow start drops the rate to a fraction of the ceiling, and never raises it", async () => {
  const bucket = limiter({ perSecond: 20, burst: 5 });

  assert.deepEqual(await bucket.slowStart(0.25, "a", "breaker closed"), { previous: 20, rate: 5, reason: "breaker closed" });
  assert.equal(await bucket.slowStart(0.5, "a", "breaker closed"), null, "already below that");
  assert.equal((await bucket.state()).rate, 5);
});

// --- Circuit breaker ---------------------------------------------------------

function breakers(options = { failureThreshold: 3, cooldownMs: 60, trialTimeoutMs: 5000 }) {
  const changes: string[] = [];
  const make = (who: string) =>
    new SharedCircuitBreaker(db.pool, "provider", options, (state: BreakerState, previous: BreakerState) => changes.push(`${who}: ${previous} -> ${state}`));
  return { a: make("a"), b: make("b"), changes };
}

test("breaker: closed lets everything through and counts consecutive failures across instances", async () => {
  const { a, b, changes } = breakers();

  assert.deepEqual(await a.permits(4, "a"), { permits: 4, state: "closed", trial: false, retryInMs: 0 });

  await a.failure("a");
  await b.failure("b");
  await b.success("b"); // a success anywhere resets the count
  await a.failure("a");
  await b.failure("b");
  assert.equal((await a.snapshot()).state, "closed");

  await a.failure("a");
  assert.equal((await b.snapshot()).state, "open", "the third consecutive failure opens it for everyone");
  assert.deepEqual(changes, ["a: closed -> open"]);
});

test("breaker: open gives no permits to anyone until the cooldown has passed", async () => {
  const { a, b } = breakers({ failureThreshold: 1, cooldownMs: 80, trialTimeoutMs: 5000 });
  await a.failure("a");

  for (const [breaker, owner] of [[a, "a"], [b, "b"]] as const) {
    const permit = await breaker.permits(4, owner);
    assert.equal(permit.permits, 0);
    assert.ok(permit.retryInMs > 0 && permit.retryInMs <= 80);
  }
});

test("breaker: after the cooldown exactly one instance gets exactly one trial", async () => {
  const { a, b, changes } = breakers({ failureThreshold: 1, cooldownMs: 30, trialTimeoutMs: 5000 });
  await a.failure("a");
  await wait(40);

  const permits = await Promise.all([a.permits(4, "a"), b.permits(4, "b"), a.permits(4, "a"), b.permits(4, "b")]);

  assert.equal(permits.reduce((total, permit) => total + permit.permits, 0), 1);
  assert.equal(permits.filter((permit) => permit.trial).length, 1);
  assert.equal(changes.filter((change) => change.endsWith("open -> half_open")).length, 1);
});

test("breaker: a successful trial closes it; only the trial's owner can decide", async () => {
  const { a, b, changes } = breakers({ failureThreshold: 1, cooldownMs: 20, trialTimeoutMs: 5000 });
  await a.failure("a");
  await wait(30);
  assert.equal((await a.permits(1, "a")).trial, true);

  await b.success("b"); // a straggler from before the breaker opened
  assert.equal((await a.snapshot()).state, "half_open", "someone else's result does not settle the trial");

  await a.success("a");
  assert.equal((await b.snapshot()).state, "closed");
  assert.equal((await b.permits(4, "b")).permits, 4);
  assert.deepEqual(changes, ["a: closed -> open", "a: open -> half_open", "a: half_open -> closed"]);
});

test("breaker: a failed trial opens it for another full cooldown", async () => {
  const { a, b } = breakers({ failureThreshold: 1, cooldownMs: 40, trialTimeoutMs: 5000 });
  await a.failure("a");
  await wait(50);
  await a.permits(1, "a");

  await a.failure("a");

  const permit = await b.permits(1, "b");
  assert.equal(permit.state, "open");
  assert.equal(permit.permits, 0);
  assert.ok(permit.retryInMs > 20);
});

test("breaker: a trial that was never used, or whose owner vanished, can be taken over", async () => {
  const { a, b } = breakers({ failureThreshold: 1, cooldownMs: 20, trialTimeoutMs: 60 });
  await a.failure("a");
  await wait(30);
  await a.permits(1, "a");

  assert.equal((await b.permits(1, "b")).permits, 0, "the trial is taken");

  await a.abandonTrial("a");
  assert.equal((await b.permits(1, "b")).trial, true, "given back, so b takes it");

  assert.equal((await a.permits(1, "a")).permits, 0);
  await wait(70); // b never reports back
  assert.equal((await a.permits(1, "a")).trial, true, "b's trial timed out");
});
