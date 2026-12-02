import assert from "node:assert/strict";
import { test } from "node:test";
import { MailroomClient, ProviderError } from "../src/provider.ts";

const email = { channel: "email" as const, to: "maya@example.com", subject: "Hi", body: "Hello", reference: "ntf-1" };

interface Call {
  url: string;
  init: RequestInit;
}

/** A client whose HTTP calls are answered by `respond`. */
function client(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const request = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { provider: new MailroomClient({ url: "http://mailroom.test/", apiKey: "key", lookupTimeoutMs: 50 }, request), calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const failure = async (work: Promise<unknown>): Promise<ProviderError> => {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof ProviderError, `expected a ProviderError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected the call to fail");
};

test("send posts the e-mail with our reference and returns the provider's id", async () => {
  const { provider, calls } = client(() => json(202, { id: "msg_1", status: "accepted" }));

  assert.deepEqual(await provider.send(email), { id: "msg_1" });

  assert.equal(calls[0]!.url, "http://mailroom.test/v1/messages");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), email);
  assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer key");
});

test("send carries the channel, and leaves the subject out of a text message", async () => {
  const { provider, calls } = client(() => json(202, { id: "msg_2", status: "accepted" }));

  await provider.send({ channel: "sms", to: "+15551230001", subject: null, body: "Pickup: game cancelled", reference: "d-2" });

  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { channel: "sms", to: "+15551230001", body: "Pickup: game cancelled", reference: "d-2" });
});

test("a rejection for a bad address is marked as such; other permanent failures are not", async () => {
  const bad = await failure(client(() => json(422, { error: "invalid_recipient", message: "nope" })).provider.send(email));
  const other = await failure(client(() => json(413, { error: "too_large" })).provider.send(email));

  assert.deepEqual([bad.kind, bad.badAddress], ["permanent", true]);
  assert.deepEqual([other.kind, other.badAddress], ["permanent", false]);
});

test("send classifies the provider's answers by what is safe to do next", async () => {
  const cases: Array<[Response, string, number?]> = [
    [json(503, { error: "temporarily_unavailable" }), "temporary"],
    [json(500, {}), "temporary"],
    [json(401, {}), "temporary"], // our credentials, not this message: a deploy may fix it
    [json(422, { error: "invalid_recipient", message: "nobody@invalid.test cannot receive mail" }), "permanent"],
    [json(400, {}), "permanent"],
    [json(429, { error: "rate_limited", retry_after_ms: 350 }), "rate_limited", 350],
    [json(429, {}, { "retry-after": "2" }), "rate_limited", 2000],
  ];

  for (const [response, kind, retryAfterMs] of cases) {
    const error = await failure(client(() => response).provider.send(email));
    assert.equal(error.kind, kind, `HTTP ${response.status}`);
    assert.equal(error.retryAfterMs, retryAfterMs);
  }
});

test("send: a refused connection is temporary - the request never left", async () => {
  const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const { provider } = client(() => Promise.reject(refused));

  assert.equal((await failure(provider.send(email))).kind, "temporary");
});

test("send: a timeout, a dropped connection or an unreadable acceptance is unknown", async () => {
  const hung = client((call) => new Promise<Response>((_resolve, reject) => call.init.signal!.addEventListener("abort", () => reject(call.init.signal!.reason))));
  assert.equal((await failure(hung.provider.send(email, AbortSignal.timeout(10)))).kind, "unknown");

  const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  assert.equal((await failure(client(() => Promise.reject(reset)).provider.send(email))).kind, "unknown");

  const garbled = client(() => new Response("<html>gateway</html>", { status: 202 }));
  assert.equal((await failure(garbled.provider.send(email))).kind, "unknown");
});

test("get returns the message, or null when the provider does not know it", async () => {
  const known = client(() => json(200, { id: "msg_1", status: "bounced", bounce_reason: "mailbox does not exist", bounce_type: "hard", settled_at: "2026-01-01T10:00:00.000Z" }));
  assert.deepEqual(await known.provider.get("msg_1"), { id: "msg_1", status: "bounced", bounceReason: "mailbox does not exist", hardBounce: true, settledAt: "2026-01-01T10:00:00.000Z" });

  const soft = client(() => json(200, { id: "msg_2", status: "bounced", bounce_reason: "mailbox is full", bounce_type: "soft", settled_at: null }));
  assert.equal((await soft.provider.get("msg_2"))?.hardBounce, false);
  assert.equal(known.calls[0]!.url, "http://mailroom.test/v1/messages/msg_1");

  assert.equal(await client(() => json(404, { error: "not_found" })).provider.get("msg_x"), null);
});

test("search asks by reference and maps the results", async () => {
  const { provider, calls } = client(() => json(200, { messages: [{ id: "msg_1", status: "accepted", bounce_reason: null, settled_at: null }] }));

  assert.deepEqual(await provider.search("ntf 1&x"), [{ id: "msg_1", status: "accepted", bounceReason: null, hardBounce: false, settledAt: null }]);
  assert.equal(calls[0]!.url, "http://mailroom.test/v1/messages?reference=ntf%201%26x");
});

test("a failed lookup is always temporary: reads are safe to repeat", async () => {
  assert.equal((await failure(client(() => json(503, {})).provider.search("ntf-1"))).kind, "temporary");
  assert.equal((await failure(client(() => Promise.reject(new TypeError("fetch failed"))).provider.get("msg_1"))).kind, "temporary");

  const hung = client((call) => new Promise<Response>((_resolve, reject) => call.init.signal!.addEventListener("abort", () => reject(call.init.signal!.reason))));
  assert.equal((await failure(hung.provider.search("ntf-1"))).kind, "temporary", "lookups time out on their own");
});
