import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelHistory } from "../src/history.ts";

const keep = { size: 3, ttlMs: 1000 };
const seqs = (replay: ReturnType<ChannelHistory["since"]>) => (replay.status === "ok" ? replay.messages.map((m) => m.seq) : replay.status);

test("numbers messages per channel, starting at 1", () => {
  const history = new ChannelHistory("epoch-1");

  assert.equal(history.currentSeq("event:1"), 0);
  assert.equal(history.append("event:1", "a", {}, keep, 0).seq, 1);
  assert.equal(history.append("event:1", "b", {}, keep, 0).seq, 2);
  assert.equal(history.append("event:2", "a", {}, keep, 0).seq, 1);
  assert.equal(history.currentSeq("event:1"), 2);
});

test("replays exactly what a client missed", () => {
  const history = new ChannelHistory("epoch-1");
  for (const event of ["a", "b", "c"]) history.append("event:1", event, {}, keep, 0);

  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 1, keep, 0)), [2, 3]);
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 3, keep, 0)), [], "already up to date");
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 0, keep, 0)), [1, 2, 3], "everything, while it is all still retained");
});

test("asks for a resync once the missed messages fell out of the size limit", () => {
  const history = new ChannelHistory("epoch-1");
  for (const event of ["a", "b", "c", "d", "e"]) history.append("event:1", event, {}, keep, 0);

  assert.equal(history.retained("event:1"), 3);
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 2, keep, 0)), [3, 4, 5], "the oldest retained message is the next one needed");
  assert.equal(seqs(history.since("event:1", "epoch-1", 1, keep, 0)), "resync", "message 2 is gone, so there would be a hole");
});

test("asks for a resync once the missed messages are older than the time limit", () => {
  const history = new ChannelHistory("epoch-1");
  history.append("event:1", "a", {}, keep, 0);
  history.append("event:1", "b", {}, keep, 900);

  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 0, keep, 1000)), [1, 2]);
  assert.equal(seqs(history.since("event:1", "epoch-1", 0, keep, 1500)), "resync", "message 1 expired");
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 1, keep, 1500)), [2]);
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 2, keep, 99_999)), [], "being up to date never needs history");
});

test("asks for a resync when the client's numbers are from another epoch or from the future", () => {
  const history = new ChannelHistory("epoch-2");
  history.append("event:1", "a", {}, keep, 0);

  assert.equal(seqs(history.since("event:1", "epoch-1", 1, keep, 0)), "resync", "the process restarted");
  assert.equal(seqs(history.since("event:1", "epoch-2", 7, keep, 0)), "resync", "we never sent 7");
  assert.equal(seqs(history.since("event:1", "epoch-2", -1, keep, 0)), "resync");
});

test("a channel kind that keeps no history still numbers messages, and can only confirm 'up to date'", () => {
  const history = new ChannelHistory("epoch-1");
  const none = { size: 0, ttlMs: 0 };
  history.append("event:1", "a", {}, none, 0);
  history.append("event:1", "b", {}, none, 0);

  assert.equal(history.retained("event:1"), 0);
  assert.deepEqual(seqs(history.since("event:1", "epoch-1", 2, none, 0)), []);
  assert.equal(seqs(history.since("event:1", "epoch-1", 1, none, 0)), "resync");
});
