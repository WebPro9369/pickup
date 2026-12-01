import assert from "node:assert/strict";
import { test } from "node:test";
import { Hub } from "../src/hub.ts";

function fakeSubscriber() {
  const frames: unknown[] = [];
  return { frames, send: (frame: string) => void frames.push(JSON.parse(frame)) };
}

test("publish reaches only the channel's subscribers", () => {
  const hub = new Hub();
  const onOne = fakeSubscriber();
  const onTwo = fakeSubscriber();
  hub.subscribe(onOne, "event:1");
  hub.subscribe(onTwo, "event:2");

  const delivered = hub.publish("event:1", "comment.created", { id: 7 }, new Date("2026-01-01T10:00:00Z"));

  assert.equal(delivered, 1);
  assert.deepEqual(onOne.frames, [
    { type: "message", channel: "event:1", event: "comment.created", data: { id: 7 }, sent_at: "2026-01-01T10:00:00.000Z" },
  ]);
  assert.deepEqual(onTwo.frames, []);
});

test("publish to a channel nobody listens to delivers nothing", () => {
  assert.equal(new Hub().publish("event:1", "roster.changed", {}), 0);
});

test("subscribing twice does not duplicate messages", () => {
  const hub = new Hub();
  const subscriber = fakeSubscriber();
  hub.subscribe(subscriber, "event:1");
  hub.subscribe(subscriber, "event:1");

  assert.equal(hub.publish("event:1", "roster.changed", {}), 1);
  assert.equal(subscriber.frames.length, 1);
});

test("unsubscribe and remove stop delivery and free empty channels", () => {
  const hub = new Hub();
  const subscriber = fakeSubscriber();
  hub.subscribe(subscriber, "event:1");
  hub.subscribe(subscriber, "event:2");

  hub.unsubscribe(subscriber, "event:1");
  assert.equal(hub.subscriberCount("event:1"), 0);
  assert.deepEqual(hub.stats(), { channels: 1, subscriptions: 1 });

  hub.remove(subscriber);
  assert.deepEqual(hub.stats(), { channels: 0, subscriptions: 0 });
});

test("one broken subscriber does not block the others", () => {
  const hub = new Hub();
  const healthy = fakeSubscriber();
  hub.subscribe({ send: () => { throw new Error("socket closed"); } }, "event:1");
  hub.subscribe(healthy, "event:1");

  assert.equal(hub.publish("event:1", "roster.changed", {}), 1);
  assert.equal(healthy.frames.length, 1);
});
