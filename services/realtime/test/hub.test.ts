import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveChannel, type ChannelKind } from "../src/channels.ts";
import { ChannelHistory } from "../src/history.ts";
import { Hub, type Subscriber } from "../src/hub.ts";

type Frame = Record<string, unknown>;

function subscriber(id: string, name = `User ${id}`) {
  const frames: Frame[] = [];
  const fake: Subscriber & { frames: Frame[] } = { user: { id, name }, frames, send: (frame) => (frames.push(frame as Frame), true) };
  return fake;
}

const quiet: ChannelKind = { name: "quiet", pattern: /^quiet:(\d+)$/, authorize: () => true, history: { size: 0, ttlMs: 0 }, presence: false };
const channel = (name: string) => resolveChannel(name, [quiet]) ?? resolveChannel(name)!;
const newHub = (now = () => 1_767_261_600_000) => new Hub(new ChannelHistory("epoch-1"), now);

test("publish numbers the message and reaches only that channel's subscribers", () => {
  const hub = newHub();
  const onOne = subscriber("1");
  const onTwo = subscriber("2");
  hub.subscribe(onOne, channel("quiet:1"));
  hub.subscribe(onTwo, channel("quiet:2"));

  assert.deepEqual(hub.publish(channel("quiet:1"), "comment.created", { id: 7 }), { seq: 1, delivered: 1 });
  assert.deepEqual(hub.publish(channel("quiet:1"), "comment.created", { id: 8 }), { seq: 2, delivered: 1 });

  assert.deepEqual(onOne.frames[0], {
    type: "message", channel: "quiet:1", seq: 1, event: "comment.created", data: { id: 7 }, sent_at: "2026-01-01T10:00:00.000Z",
  });
  assert.equal(onOne.frames.length, 2);
  assert.deepEqual(onTwo.frames, []);
});

test("publishing to a channel nobody listens to still advances the sequence", () => {
  const hub = newHub();

  assert.deepEqual(hub.publish(channel("event:1"), "roster.changed", {}), { seq: 1, delivered: 0 });
  assert.equal(hub.subscribe(subscriber("1"), channel("event:1")).seq, 1);
});

test("subscribing twice does not duplicate messages or presence", () => {
  const hub = newHub();
  const maya = subscriber("1", "Maya");
  hub.subscribe(maya, channel("event:1"));
  hub.subscribe(maya, channel("event:1"));

  assert.equal(hub.publish(channel("event:1"), "roster.changed", {}).delivered, 1);
  assert.deepEqual(hub.members("event:1"), [{ id: "1", name: "Maya" }]);
});

test("a resuming subscriber gets what it missed, or is told to resync", () => {
  const hub = newHub();
  for (const id of [1, 2, 3]) hub.publish(channel("event:1"), "comment.created", { id });

  const caughtUp = hub.subscribe(subscriber("1"), channel("event:1"), { epoch: "epoch-1", lastSeq: 1 });
  assert.equal(caughtUp.seq, 3);
  assert.deepEqual((caughtUp.replay as { seq: number }[]).map((message) => message.seq), [2, 3]);

  assert.equal(hub.subscribe(subscriber("2"), channel("event:1"), { epoch: "another-life", lastSeq: 1 }).replay, "resync");
  assert.equal(hub.subscribe(subscriber("3"), channel("event:1")).replay, undefined, "no resume requested");
});

test("presence: members are listed on subscribe and others hear arrivals and departures", () => {
  const hub = newHub();
  const maya = subscriber("1", "Maya");
  const leo = subscriber("2", "Leo");

  assert.deepEqual(hub.subscribe(maya, channel("event:1")).members, [{ id: "1", name: "Maya" }]);
  assert.deepEqual(hub.subscribe(leo, channel("event:1")).members, [{ id: "1", name: "Maya" }, { id: "2", name: "Leo" }]);

  assert.deepEqual(maya.frames, [{ type: "presence", channel: "event:1", joined: [{ id: "2", name: "Leo" }], left: [], count: 2 }]);
  assert.deepEqual(leo.frames, [], "nobody is told about their own arrival");

  hub.unsubscribe(leo, "event:1");
  assert.deepEqual(maya.frames.at(-1), { type: "presence", channel: "event:1", joined: [], left: [{ id: "2", name: "Leo" }], count: 1 });
});

test("presence: a user with two tabs is present once, and leaves when the last tab does", () => {
  const hub = newHub();
  const maya = subscriber("1", "Maya");
  const leoTabOne = subscriber("2", "Leo");
  const leoTabTwo = subscriber("2", "Leo");
  hub.subscribe(maya, channel("event:1"));
  hub.subscribe(leoTabOne, channel("event:1"));
  hub.subscribe(leoTabTwo, channel("event:1"));

  assert.equal(maya.frames.length, 1, "one arrival, not two");
  assert.equal(hub.members("event:1").length, 2);

  hub.remove(leoTabOne);
  assert.equal(maya.frames.length, 1, "still here in the other tab");

  hub.remove(leoTabTwo);
  assert.deepEqual(maya.frames.at(-1), { type: "presence", channel: "event:1", joined: [], left: [{ id: "2", name: "Leo" }], count: 1 });
});

test("channel kinds without presence reveal nothing about other subscribers", () => {
  const hub = newHub();
  const first = subscriber("1");
  hub.subscribe(first, channel("quiet:1"));

  assert.equal(hub.subscribe(subscriber("2"), channel("quiet:1")).members, undefined);
  assert.deepEqual(first.frames, []);
});

test("unsubscribe and remove stop delivery and free empty channels", () => {
  const hub = newHub();
  const one = subscriber("1");
  hub.subscribe(one, channel("quiet:1"));
  hub.subscribe(one, channel("quiet:2"));

  assert.equal(hub.unsubscribe(one, "quiet:1"), true);
  assert.equal(hub.unsubscribe(one, "quiet:1"), false);
  assert.deepEqual(hub.stats(), { channels: 1, subscriptions: 1 });

  hub.remove(one);
  assert.deepEqual(hub.stats(), { channels: 0, subscriptions: 0 });
});

test("a subscriber that throws or refuses does not block the others, and is not counted", () => {
  const hub = newHub();
  const healthy = subscriber("3");
  hub.subscribe({ user: { id: "1" }, send: () => { throw new Error("socket closed"); } }, channel("quiet:1"));
  hub.subscribe({ user: { id: "2" }, send: () => false }, channel("quiet:1"));
  hub.subscribe(healthy, channel("quiet:1"));

  assert.equal(hub.publish(channel("quiet:1"), "roster.changed", {}).delivered, 1);
  assert.equal(healthy.frames.length, 1);
});
