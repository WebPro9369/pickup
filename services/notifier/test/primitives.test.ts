import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffDelay } from "../src/backoff.ts";
import { CircuitBreaker, type BreakerState } from "../src/circuitBreaker.ts";
import { RateLimiter } from "../src/rateLimiter.ts";
import { sign, verify } from "../src/signature.ts";

test("backoff doubles per attempt, is capped, and is jittered below the ceiling", () => {
  const top = () => 0.999999;

  assert.equal(backoffDelay(1, 1000, 60_000, top), 999);
  assert.equal(backoffDelay(2, 1000, 60_000, top), 1999);
  assert.equal(backoffDelay(4, 1000, 60_000, top), 7999);
  assert.equal(backoffDelay(20, 1000, 60_000, top), 59_999);
  assert.equal(backoffDelay(3, 1000, 60_000, () => 0), 0);
  assert.equal(backoffDelay(3, 1000, 60_000, () => 0.5), 2000);
});

test("rate limiter: a burst passes, then tokens come back at the refill rate", () => {
  let now = 0;
  const limiter = new RateLimiter({ perSecond: 2, burst: 3 }, () => now);

  assert.deepEqual([limiter.tryTake(), limiter.tryTake(), limiter.tryTake(), limiter.tryTake()], [true, true, true, false]);
  assert.equal(limiter.waitMs(), 500);

  now += 500;
  assert.equal(limiter.tryTake(), true);
  assert.equal(limiter.tryTake(), false);

  now += 60_000;
  assert.equal(limiter.available(), 3, "never holds more than the burst");
});

test("rate limiter: take() waits its turn, in order, and aborted waiters do not block the queue", async () => {
  const limiter = new RateLimiter({ perSecond: 200, burst: 1 });
  const order: string[] = [];
  const impatient = new AbortController();

  await limiter.take();
  const first = limiter.take().then(() => order.push("first"));
  const abandoned = limiter.take(impatient.signal).then(() => order.push("abandoned"));
  const last = limiter.take().then(() => order.push("last"));
  impatient.abort();

  await assert.rejects(abandoned, { name: "AbortError" });
  await Promise.all([first, last]);
  assert.deepEqual(order, ["first", "last"]);
});

test("circuit breaker: opens after consecutive failures, trials once after the cooldown", () => {
  let now = 0;
  const changes: BreakerState[] = [];
  const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 }, () => now, (state) => changes.push(state));

  breaker.failure();
  breaker.failure();
  breaker.success();
  breaker.failure();
  breaker.failure();
  assert.equal(breaker.state, "closed", "a success in between resets the count");
  assert.equal(breaker.permits(4), 4);

  breaker.failure();
  assert.equal(breaker.state, "open");
  assert.equal(breaker.permits(4), 0);
  assert.equal(breaker.retryInMs(), 1000);

  now += 1000;
  assert.equal(breaker.state, "half_open");
  assert.equal(breaker.permits(4), 1, "one trial only");
  breaker.begin();
  assert.equal(breaker.permits(4), 0, "not while the trial is out");

  breaker.failure();
  assert.equal(breaker.state, "open", "a failed trial starts another cooldown");

  now += 1000;
  assert.equal(breaker.permits(4), 1);
  breaker.begin();
  breaker.success();
  assert.equal(breaker.state, "closed");
  assert.equal(breaker.permits(4), 4);
  assert.deepEqual(changes, ["open", "half_open", "open", "half_open", "closed"]);
});

test("signatures verify only for the same body, secret and a recent timestamp", () => {
  const body = '{"type":"notification.sent"}';
  const header = sign(body, "secret", 1_700_000_000);

  assert.match(header, /^t=1700000000,v1=[0-9a-f]{64}$/);
  assert.equal(verify(header, body, "secret", 300, 1_700_000_100), true);
  assert.equal(verify(header, body + " ", "secret", 300, 1_700_000_100), false, "tampered body");
  assert.equal(verify(header, body, "other", 300, 1_700_000_100), false, "wrong secret");
  assert.equal(verify(header, body, "secret", 300, 1_700_000_301), false, "too old");
  assert.equal(verify(header.replace("t=1700000000", "t=1700000200"), body, "secret", 300, 1_700_000_200), false, "timestamp is signed");
  assert.equal(verify(undefined, body, "secret"), false);
  assert.equal(verify("garbage", body, "secret"), false);
});
