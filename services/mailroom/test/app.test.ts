import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { buildApp, type MailroomApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { SIGNATURE_HEADER, verify } from "../src/signature.ts";

const API_KEY = "test-key";
const authorized = { authorization: `Bearer ${API_KEY}` };
const RECEIPT_URLS = ["http://notifier-a.test/receipts", "http://notifier-b.test/receipts"];

// Calm and instant: tests switch on the one behaviour they are about.
const config: Config = {
  port: 0,
  apiKey: API_KEY,
  rateLimits: { email: { perSecond: 1000, burst: 1000 }, push: { perSecond: 1000, burst: 1000 }, sms: { perSecond: 1000, burst: 1000 } },
  receiptUrls: RECEIPT_URLS,
  receiptSecret: "receipt-secret",
  chaos: {
    failureRate: 0, ghostRate: 0, rejectRate: 0, bounceRate: 0, minLatencyMs: 0, maxLatencyMs: 0,
    minDeliveryMs: 0, maxDeliveryMs: 0, maxLookupLagMs: 0, duplicateReceiptRate: 0, dropReceiptRate: 0,
  },
  logger: false,
};

const email = { to: "maya@example.com", subject: "Sam joined", body: "Sam is in.", reference: "ntf-1" };

interface PostedReceipt {
  url: string;
  signature: string;
  body: string;
  receipt: { id: string; type: string; message: { id: string; reference: string; status: string } };
}

let service: MailroomApp;
let posted: PostedReceipt[];
let receiverStatuses: number[];

function start(overrides: Partial<Config> = {}) {
  posted = [];
  receiverStatuses = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    posted.push({ url: String(url), signature: (init?.headers as Record<string, string>)[SIGNATURE_HEADER]!, body, receipt: JSON.parse(body) });
    return new Response(null, { status: receiverStatuses.shift() ?? 204 });
  }) as typeof globalThis.fetch;

  service = buildApp({ ...config, ...overrides, rateLimits: { ...config.rateLimits, ...overrides.rateLimits }, chaos: { ...config.chaos, ...overrides.chaos } }, { fetch });
  return service;
}

beforeEach(() => void start());
afterEach(() => service.app.close());

const send = (payload: unknown = email, headers: Record<string, string> = authorized) =>
  service.app.inject({ method: "POST", url: "/v1/messages", headers, payload: payload as object });
const get = (url: string) => service.app.inject({ url, headers: authorized });
/** Lets the delivery timers fire and the receipts go out. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  await service.receipts.idle();
};

test("accepts a message, delivers it shortly after, and sends a signed receipt", async () => {
  const response = await send();

  assert.equal(response.statusCode, 202);
  assert.equal(response.json().status, "accepted");
  const id = response.json().id as string;
  assert.match(id, /^msg_/);

  await settle();

  assert.equal((await get(`/v1/messages/${id}`)).json().status, "delivered");
  assert.deepEqual((await get("/inbox")).json().emails.map((mail: { to: string; body: string }) => [mail.to, mail.body]), [["maya@example.com", "Sam is in."]]);

  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.url, RECEIPT_URLS[0]);
  assert.equal(verify(posted[0]!.signature, posted[0]!.body, "receipt-secret"), true);
  assert.deepEqual([posted[0]!.receipt.type, posted[0]!.receipt.message.id, posted[0]!.receipt.message.reference], ["message.delivered", id, "ntf-1"]);
});

test("a refused send (503) accepts nothing", async () => {
  start({ chaos: { ...config.chaos, failureRate: 1 } });

  assert.equal((await send()).statusCode, 503);
  assert.equal((await get("/stats")).json().accepted, 0);
});

test("a bad recipient is rejected for good with 422", async () => {
  const response = await send({ ...email, to: "nobody@invalid.test" });

  assert.equal(response.statusCode, 422);
  assert.equal(response.json().error, "invalid_recipient");
  assert.equal((await get("/stats")).json().accepted, 0);
});

test("an accepted message can bounce, with a receipt saying so", async () => {
  const { id } = (await send({ ...email, to: "gone@bounce.test" })).json();

  await settle();

  const message = (await get(`/v1/messages/${id}`)).json();
  assert.deepEqual([message.status, message.bounce_reason, message.bounce_type], ["bounced", "mailbox does not exist", "hard"]);
  assert.equal((await get("/inbox")).json().count, 0);
  assert.equal(posted[0]!.receipt.type, "message.bounced");
  assert.equal((posted[0]!.receipt.message as { bounce_type?: string }).bounce_type, "hard");
});

test("a bounce at random is soft: the message was unlucky, the address is fine", async () => {
  start({ chaos: { ...config.chaos, bounceRate: 1 } });
  const { id } = (await send()).json();

  await settle();

  const message = (await get(`/v1/messages/${id}`)).json();
  assert.deepEqual([message.status, message.bounce_reason, message.bounce_type], ["bounced", "mailbox is full", "soft"]);
});

test("over the rate limit: 429 with how long to wait, and nothing accepted", async () => {
  start({ rateLimits: { ...config.rateLimits, email: { perSecond: 2, burst: 2 } } });

  assert.deepEqual([(await send()).statusCode, (await send()).statusCode], [202, 202]);
  const limited = await send();

  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["retry-after"], "1");
  assert.ok(limited.json().retry_after_ms > 0 && limited.json().retry_after_ms <= 500);
  const stats = (await get("/stats")).json();
  assert.deepEqual([stats.accepted, stats.rate_limited], [2, 1]);
  assert.deepEqual(stats.by_channel.email, { accepted: 2, rate_limited: 1 });

  assert.equal((await send({ channel: "sms", to: "+15551230001", body: "hi" })).statusCode, 202, "each channel has its own allowance");
});

test("push and SMS are carried too, each with its own address format", async () => {
  const push = await send({ channel: "push", to: "device-token-abc123", subject: "Game cancelled", body: "Sunday basketball is off.", reference: "d-1" });
  const sms = await send({ channel: "sms", to: "+15551230001", body: "Sunday basketball is off.", reference: "d-2" });
  assert.deepEqual([push.statusCode, sms.statusCode], [202, 202]);

  await settle();

  const all = (await get("/inbox")).json();
  assert.deepEqual(all.messages.map((m: { channel: string }) => m.channel).sort(), ["push", "sms"]);
  const onlySms = (await get("/inbox?channel=sms")).json();
  assert.deepEqual(onlySms.messages.map((m: { to: string; subject: string }) => [m.to, m.subject]), [["+15551230001", ""]]);
  assert.equal(posted.length, 2, "receipts for both");
});

test("an address that is malformed for its channel is rejected for good", async () => {
  for (const bad of [
    { channel: "sms", to: "maya@example.com", body: "hi" },
    { channel: "sms", to: "5551230001", body: "hi" },
    { channel: "push", to: "short", body: "hi" },
    { channel: "email", to: "+15551230001", subject: "x", body: "hi" },
  ]) {
    const response = await send(bad);
    assert.equal(response.statusCode, 422, JSON.stringify(bad));
    assert.equal(response.json().error, "invalid_recipient");
  }
});

test("each channel has addresses that always bounce or are always rejected", async () => {
  assert.equal((await send({ channel: "push", to: "invalid-token-123", body: "hi" })).statusCode, 422);
  assert.equal((await send({ channel: "sms", to: "+15551239999", body: "hi" })).statusCode, 422);

  const push = (await send({ channel: "push", to: "bounce-token-123", body: "hi" })).json();
  const sms = (await send({ channel: "sms", to: "+15551230000", body: "hi" })).json();
  await settle();

  assert.equal((await get(`/v1/messages/${push.id}`)).json().bounce_reason, "device token is no longer registered");
  assert.equal((await get(`/v1/messages/${sms.id}`)).json().bounce_reason, "number is not in service");
});

test("search by reference finds every message sent with it", async () => {
  const first = (await send()).json().id;
  const second = (await send()).json().id;
  await send({ ...email, reference: "something-else" });

  const found = (await get("/v1/messages?reference=ntf-1")).json().messages;

  assert.deepEqual(found.map((message: { id: string }) => message.id), [first, second]);
  assert.deepEqual((await get("/v1/messages?reference=never-used")).json().messages, []);
});

test("search lags: a fresh message is not found until the index catches up, but GET by id sees it at once", async () => {
  start({ chaos: { ...config.chaos, maxLookupLagMs: 80 } });
  service.mailroom.random = () => 0.5; // 40ms of lag
  const { id } = (await send()).json();

  assert.deepEqual((await get("/v1/messages?reference=ntf-1")).json().messages, []);
  assert.equal((await get(`/v1/messages/${id}`)).statusCode, 200);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await get("/v1/messages?reference=ntf-1")).json().messages.length, 1);
});

test("a ghosted send is accepted and delivered, but the caller never gets an answer", async () => {
  start({ chaos: { ...config.chaos, ghostRate: 1 } });
  await service.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = service.app.server.address() as AddressInfo;

  const attempt = fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { ...authorized, "Content-Type": "application/json" },
    body: JSON.stringify(email),
    signal: AbortSignal.timeout(60),
  });

  await assert.rejects(attempt, { name: "TimeoutError" });
  await settle();
  assert.equal((await get("/v1/messages?reference=ntf-1")).json().messages[0].status, "delivered");
});

test("a caller that hangs up before the send was processed gets nothing accepted", async () => {
  start({ chaos: { ...config.chaos, minLatencyMs: 80, maxLatencyMs: 80 } });
  await service.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = service.app.server.address() as AddressInfo;

  const attempt = fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { ...authorized, "Content-Type": "application/json" },
    body: JSON.stringify(email),
    signal: AbortSignal.timeout(20),
  });

  await assert.rejects(attempt, { name: "TimeoutError" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await get("/stats")).json().accepted, 0);
});

test("receipts: retried against the next URL when one fails", async () => {
  receiverStatuses = [500];
  await send();

  await settle();
  await new Promise((resolve) => setTimeout(resolve, 550)); // one retry interval
  await service.receipts.idle();

  assert.deepEqual(posted.map((receipt) => receipt.url), RECEIPT_URLS);
  assert.equal(posted[0]!.receipt.id, posted[1]!.receipt.id, "a retry is the same receipt");
});

test("receipts: can be duplicated (as separate receipts) or lost", async () => {
  start({ chaos: { ...config.chaos, duplicateReceiptRate: 1 } });
  await send();
  await settle();
  assert.equal(posted.length, 2);
  assert.notEqual(posted[0]!.receipt.id, posted[1]!.receipt.id);
  assert.equal(posted[0]!.receipt.message.id, posted[1]!.receipt.message.id);
  await service.app.close();

  start({ chaos: { ...config.chaos, dropReceiptRate: 1 } });
  const { id } = (await send()).json();
  await settle();
  assert.equal(posted.length, 0);
  assert.equal((await get(`/v1/messages/${id}`)).json().status, "delivered", "the status is still there for the asking");
});

test("requires the API key, validates input, and reports unknown ids", async () => {
  assert.equal((await send(email, {})).statusCode, 401);
  assert.equal((await send({ to: "maya@example.com", subject: "x" })).statusCode, 400);
  assert.equal((await send({ channel: "fax", to: "maya@example.com", body: "y" })).statusCode, 400);
  assert.equal((await get("/v1/messages/msg_nope")).statusCode, 404);
  assert.equal((await get("/v1/messages")).statusCode, 400);
  assert.equal((await service.app.inject({ url: "/health" })).statusCode, 200);
});

test("chaos can be changed at runtime and the inbox cleared", async () => {
  const updated = await service.app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 1 } });
  assert.equal(updated.json().failureRate, 1);
  assert.equal((await send()).statusCode, 503);
  assert.equal((await service.app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 2 } })).statusCode, 400);

  await service.app.inject({ method: "PUT", url: "/chaos", headers: authorized, payload: { failureRate: 0 } });
  await send();
  await settle();
  assert.equal((await service.app.inject({ method: "DELETE", url: "/inbox", headers: authorized })).statusCode, 204);
  assert.equal((await get("/inbox")).json().count, 0);
});
