import assert from "node:assert/strict";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { isInternalRequest, verifyUserToken } from "../src/auth.ts";
import { resolveChannel } from "../src/channels.ts";

const SECRET = "test-secret";

test("accepts a valid token and exposes the user", () => {
  const token = jwt.sign({ sub: "42", name: "Maya" }, SECRET, { algorithm: "HS256", expiresIn: 60 });

  const verified = verifyUserToken(token, SECRET);

  assert.deepEqual(verified?.user, { id: "42", name: "Maya" });
  assert.ok(Math.abs(verified!.expiresAt - (Date.now() + 60_000)) < 2000, "expiry is reported in milliseconds");
});

test("rejects missing, forged, expired and subject-less tokens", () => {
  assert.equal(verifyUserToken(null, SECRET), null);
  assert.equal(verifyUserToken("garbage", SECRET), null);
  assert.equal(verifyUserToken(jwt.sign({ sub: "42" }, "other-secret", { expiresIn: 60 }), SECRET), null);
  assert.equal(verifyUserToken(jwt.sign({ sub: "42" }, SECRET, { expiresIn: -10 }), SECRET), null);
  assert.equal(verifyUserToken(jwt.sign({ name: "nobody" }, SECRET, { expiresIn: 60 }), SECRET), null);
  assert.equal(verifyUserToken(jwt.sign({ sub: "42" }, SECRET), SECRET), null, "tokens must expire");
});

test("rejects unsigned tokens", () => {
  const unsigned = jwt.sign({ sub: "42" }, "", { algorithm: "none", expiresIn: 60 });

  assert.equal(verifyUserToken(unsigned, SECRET), null);
});

test("internal requests need the exact bearer token", () => {
  assert.equal(isInternalRequest("Bearer s3cret", "s3cret"), true);
  assert.equal(isInternalRequest("Bearer wrong!", "s3cret"), false);
  assert.equal(isInternalRequest("Bearer s3cret-and-more", "s3cret"), false);
  assert.equal(isInternalRequest(undefined, "s3cret"), false);
});

test("channel names resolve to their kind, with the id captured", () => {
  const event = resolveChannel("event:12");

  assert.equal(event?.kind.name, "event");
  assert.deepEqual(event?.params, ["12"]);
  assert.equal(event?.kind.authorize({ id: "42" }, event.params), true, "event pages are public");
  assert.equal(event?.kind.presence, true);
});

test("names that match no kind do not resolve", () => {
  for (const name of ["event:abc", "event:12:extra", "user:42", "", "events:1"]) {
    assert.equal(resolveChannel(name), null, name);
  }
});
