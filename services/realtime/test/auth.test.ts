import assert from "node:assert/strict";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { isInternalRequest, verifyUserToken } from "../src/auth.ts";
import { canSubscribe } from "../src/channels.ts";

const SECRET = "test-secret";

test("accepts a valid token and exposes the user", () => {
  const token = jwt.sign({ sub: "42", name: "Maya" }, SECRET, { algorithm: "HS256", expiresIn: 60 });

  assert.deepEqual(verifyUserToken(token, SECRET), { id: "42", name: "Maya" });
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

test("only event channels can be subscribed to", () => {
  const user = { id: "42" };

  assert.equal(canSubscribe(user, "event:12"), true);
  assert.equal(canSubscribe(user, "event:abc"), false);
  assert.equal(canSubscribe(user, "user:42"), false);
  assert.equal(canSubscribe(user, ""), false);
});
