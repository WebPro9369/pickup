import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffDelay } from "../src/backoff.ts";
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
