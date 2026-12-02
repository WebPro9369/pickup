import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdaptiveConfig } from "../src/config.ts";
import { decideConcurrency, decideRate, percentile, SendWindow, type WindowStats } from "../src/worker.ts";

const config: AdaptiveConfig = {
  enabled: true, intervalMs: 5000, windowMs: 30_000, minSamples: 5, targetLatencyMs: 800, errorThreshold: 0.3,
  backoffFactor: 0.7, easeFactor: 0.85, recoveryFraction: 0.1, minRateFraction: 0.1, slowStartFraction: 0.25,
};

/** A quiet, healthy window; tests override what they are about. */
const stats = (overrides: Partial<WindowStats> = {}): WindowStats => ({
  sends: 20, accepted: 20, rateLimited: 0, troubled: 0, errorRatio: 0, p50Ms: 120, p95Ms: 300, starved: 0, laneFull: 0, ...overrides,
});

// --- Measuring -----------------------------------------------------------------

test("percentile uses the nearest rank, and is 0 for nothing", () => {
  const times = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

  assert.equal(percentile(times, 0.5), 50);
  assert.equal(percentile(times, 0.95), 100);
  assert.equal(percentile(times, 0.1), 10);
  assert.equal(percentile([42], 0.95), 42);
  assert.equal(percentile([], 0.95), 0);
});

test("the window counts outcomes and measures how long sends took", () => {
  const window = new SendWindow(30_000, () => 0);
  for (const ms of [100, 110, 120, 130, 140, 150, 160, 170]) window.record("accepted", ms);
  window.record("temporary", 40);
  window.record("unknown", 1500);
  window.record("rate_limited", 5);
  window.record("permanent", 60);

  const seen = window.stats();

  assert.deepEqual([seen.sends, seen.accepted, seen.rateLimited, seen.troubled], [12, 8, 1, 2]);
  assert.equal(seen.errorRatio, 2 / 12, "a rejected address or a 429 says nothing about the provider's health");
  assert.deepEqual([seen.p50Ms, seen.p95Ms], [120, 1500]);
});

test("the window forgets what is older than its length", () => {
  let now = 0;
  const window = new SendWindow(1000, () => now);
  window.record("temporary", 50);
  window.noteStarved();
  window.noteLaneFull();

  now = 900;
  window.record("accepted", 200);
  assert.deepEqual([window.stats().sends, window.stats().starved, window.stats().laneFull], [2, 1, 1]);

  now = 1500;
  const later = window.stats();
  assert.deepEqual([later.sends, later.troubled, later.starved, later.laneFull, later.p95Ms], [1, 0, 0, 0, 200]);
});

test("an empty window is all zeroes, and clearing empties it", () => {
  const window = new SendWindow(1000, () => 0);
  assert.deepEqual(window.stats(), { sends: 0, accepted: 0, rateLimited: 0, troubled: 0, errorRatio: 0, p50Ms: 0, p95Ms: 0, starved: 0, laneFull: 0 });

  window.record("rate_limited", 5);
  window.noteStarved();
  window.clear();

  assert.deepEqual([window.stats().sends, window.stats().rateLimited, window.stats().starved], [0, 0, 0]);
});

// --- The rate ------------------------------------------------------------------

test("being rate limited even once cuts the rate sharply, whatever else is going on", () => {
  const decision = decideRate(5, 5, stats({ sends: 1, accepted: 0, rateLimited: 1 }), config);

  assert.deepEqual(decision, { rate: 3.5, reason: "the provider rate limited us 1 time(s)" });
});

test("a provider that is failing or slow has the rate eased", () => {
  const failing = decideRate(4, 5, stats({ troubled: 8, errorRatio: 0.4 }), config);
  assert.deepEqual([failing?.rate, failing?.reason], [3.4, "the provider is struggling (40% of sends failing)"]);

  const slow = decideRate(4, 5, stats({ p95Ms: 1700 }), config);
  assert.deepEqual([slow?.rate, slow?.reason], [3.4, "the provider is struggling (p95 1700ms)"]);

  const both = decideRate(4, 5, stats({ errorRatio: 0.5, p95Ms: 2000 }), config);
  assert.match(both!.reason, /50% of sends failing, p95 2000ms/);
});

test("a healthy provider gets the rate raised - but only when the rate was holding work back", () => {
  assert.equal(decideRate(3, 5, stats(), config), null, "nothing was waiting on the rate: no reason to probe");

  const raised = decideRate(3, 5, stats({ starved: 4 }), config);
  assert.deepEqual([raised?.rate, raised?.reason], [3.5, "healthy (p95 300ms) with work waiting on the rate limit"]);
});

test("the rate is not raised while things are only middling", () => {
  // Not struggling by the thresholds, but not clearly healthy either.
  assert.equal(decideRate(3, 5, stats({ starved: 4, p95Ms: 1200 }), config), null, "slower than the target");
  assert.equal(decideRate(3, 5, stats({ starved: 4, errorRatio: 0.2 }), config), null, "too many failures to push harder");
});

test("the rate stays between a floor and the ceiling", () => {
  assert.equal(decideRate(5, 5, stats({ starved: 4 }), config), null, "already at the ceiling");
  assert.equal(decideRate(4.8, 5, stats({ starved: 4 }), config)?.rate, 5, "never above it");

  assert.equal(decideRate(0.6, 5, stats({ rateLimited: 2 }), config)?.rate, 0.5, "never below a tenth of it");
  assert.equal(decideRate(0.5, 5, stats({ rateLimited: 2 }), config), null, "already on the floor");
});

test("too few sends decide nothing - unless one of them was rate limited", () => {
  const few = stats({ sends: 3, accepted: 0, troubled: 3, errorRatio: 1, p95Ms: 5000 });

  assert.equal(decideRate(5, 5, few, config), null);
  assert.ok(decideRate(5, 5, { ...few, rateLimited: 1 }, config));
});

test("with adaptive rates switched off nothing is ever decided", () => {
  const off = { ...config, enabled: false };

  assert.equal(decideRate(5, 5, stats({ rateLimited: 9 }), off), null);
  assert.equal(decideConcurrency(4, 4, stats({ p95Ms: 9000 }), off), 4);
});

test("cut after cut, then recovery step by step: the classic sawtooth", () => {
  let rate = 5;
  for (let i = 0; i < 3; i += 1) rate = decideRate(rate, 5, stats({ rateLimited: 1 }), config)!.rate;
  assert.equal(rate, 1.72, "5 -> 3.5 -> 2.45 -> 1.72");

  const climb: number[] = [];
  for (let step = decideRate(rate, 5, stats({ starved: 1 }), config); step; step = decideRate(rate, 5, stats({ starved: 1 }), config)) {
    rate = step.rate;
    climb.push(rate);
  }
  assert.deepEqual(climb, [2.22, 2.72, 3.22, 3.72, 4.22, 4.72, 5], "half a send per second at a time, back to the ceiling");
});

// --- Sends in flight -----------------------------------------------------------

test("slow or failing sends shrink the in-flight limit, by at least one, never below one", () => {
  assert.equal(decideConcurrency(8, 8, stats({ p95Ms: 1700 }), config), 6);
  assert.equal(decideConcurrency(4, 8, stats({ errorRatio: 0.5 }), config), 3);
  assert.equal(decideConcurrency(2, 8, stats({ p95Ms: 1700 }), config), 1);
  assert.equal(decideConcurrency(1, 8, stats({ p95Ms: 1700 }), config), 1);
});

test("quick sends grow it back one at a time, when it was what held work back", () => {
  assert.equal(decideConcurrency(3, 8, stats({ laneFull: 2 }), config), 4);
  assert.equal(decideConcurrency(3, 8, stats(), config), 3, "nothing was waiting on it");
  assert.equal(decideConcurrency(8, 8, stats({ laneFull: 2 }), config), 8, "never above the worker's concurrency");
  assert.equal(decideConcurrency(3, 8, stats({ laneFull: 2, p95Ms: 1200 }), config), 3, "not quick enough to add more");
});

test("the in-flight limit is left alone on too little evidence", () => {
  assert.equal(decideConcurrency(4, 8, stats({ sends: 2, p95Ms: 9000, errorRatio: 1 }), config), 4);
});
