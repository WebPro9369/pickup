import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { SIGNATURE_HEADER, verify } from "../src/signature.ts";
import { createTestDatabase, drain, fakeFetch, newNotification, testNotifier, WEBHOOK_SECRET, WEBHOOK_URL, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;

before(async () => {
  db = await createTestDatabase();
});
beforeEach(() => db.reset());
after(() => db.drop());

async function notifierWithOneSentNotification(fetch: typeof globalThis.fetch, config = {}) {
  const notifier = testNotifier(db, config, { fetch });
  const notification = await notifier.store.enqueue(newNotification({ reference: "rails-17" }));
  await drain(notifier);
  return { notifier, notification };
}

test("posts a signed event describing the outcome", async () => {
  const receiver = fakeFetch(204);
  const { notifier, notification } = await notifierWithOneSentNotification(receiver.fetch);

  assert.equal(await notifier.dispatcher.tick(), 1);

  const [request] = receiver.requests;
  assert.equal(request?.url, WEBHOOK_URL);
  assert.equal(verify(request?.headers[SIGNATURE_HEADER], request!.body, WEBHOOK_SECRET), true);

  const event = JSON.parse(request!.body);
  assert.match(event.id, /^[0-9a-f-]{36}$/);
  assert.equal(event.type, "notification.sent");
  assert.equal(event.notification.id, notification.id);
  assert.equal(event.notification.reference, "rails-17");
  assert.equal(event.channel, "email");
  assert.equal(event.notification.status, "pending", "handed to the provider, not yet delivered");
  assert.deepEqual(event.notification.deliveries.map((d: { channel: string; status: string }) => [d.channel, d.status]), [["email", "sent"]]);
  assert.equal(JSON.stringify(event).includes("Sam is in"), false, "message contents are not echoed back");

  assert.equal(await notifier.dispatcher.tick(), 0, "delivered once, not again");
});

test("retries when the receiver errors or is unreachable, keeping the same event id", async () => {
  const receiver = fakeFetch(500, new TypeError("fetch failed"), 200);
  const { notifier } = await notifierWithOneSentNotification(receiver.fetch, { webhook: { maxAttempts: 5 } });

  await notifier.dispatcher.tick();
  await notifier.dispatcher.tick();
  await notifier.dispatcher.tick();

  assert.equal(receiver.requests.length, 3);
  assert.equal(new Set(receiver.requests.map((request) => JSON.parse(request.body).id)).size, 1);
  assert.equal((await notifier.store.stats()).webhooks_pending, 0);
});

test("gives up after maxAttempts and keeps the event for inspection", async () => {
  const receiver = fakeFetch(503);
  const { notifier } = await notifierWithOneSentNotification(receiver.fetch, { webhook: { maxAttempts: 2 } });

  await notifier.dispatcher.tick();
  await notifier.dispatcher.tick();
  await notifier.dispatcher.tick();

  assert.equal(receiver.requests.length, 2);
  const stats = await notifier.store.stats();
  assert.equal(stats.webhooks_abandoned, 1);
  assert.equal(stats.webhooks_pending, 0);
  const { rows } = await db.pool.query("SELECT last_error FROM webhook_events");
  assert.equal(rows[0].last_error, "receiver answered 503");
});

test("is disabled when no URL is configured", async () => {
  const receiver = fakeFetch(200);
  const notifier = testNotifier(db, { webhook: { url: "" } }, { fetch: receiver.fetch });

  assert.equal(notifier.dispatcher.enabled, false);
  notifier.dispatcher.start();
  await notifier.dispatcher.stop();
  assert.equal(receiver.requests.length, 0);
});
