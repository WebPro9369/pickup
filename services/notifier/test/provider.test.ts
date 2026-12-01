import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeEmailProvider, ProviderError, type Chaos } from "../src/provider.ts";

const calm: Chaos = { failureRate: 0, ghostRate: 0, minLatencyMs: 0, maxLatencyMs: 0 };
const email = { to: "maya@example.com", subject: "Hi", body: "Hello" };

test("a healthy provider delivers to the outbox", async () => {
  const provider = new FakeEmailProvider(calm);

  const sent = await provider.send(email);

  assert.match(sent.providerMessageId, /^msg_/);
  assert.deepEqual(provider.outbox().map((message) => message.to), ["maya@example.com"]);
});

test("a failing provider delivers nothing", async () => {
  const provider = new FakeEmailProvider({ ...calm, failureRate: 1 });

  await assert.rejects(provider.send(email), ProviderError);
  assert.equal(provider.outbox().length, 0);
});

test("a ghosting provider delivers but never answers", async () => {
  const provider = new FakeEmailProvider({ ...calm, ghostRate: 1 });

  await assert.rejects(provider.send(email, AbortSignal.timeout(20)), { name: "AbortError" });
  assert.equal(provider.outbox().length, 1);
});

test("the outcome follows the dice: fail, then ghost, then succeed", async () => {
  const rolls = [0.05, 0, 0.15, 0, 0.9, 0];
  const provider = new FakeEmailProvider({ ...calm, failureRate: 0.1, ghostRate: 0.1 }, () => rolls.shift() ?? 0);

  await assert.rejects(provider.send(email), ProviderError);
  await assert.rejects(provider.send(email, AbortSignal.timeout(20)), { name: "AbortError" });
  await provider.send(email);

  assert.equal(provider.outbox().length, 2);
});
