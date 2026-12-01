import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Limits } from "../src/config.ts";
import { CloseCode, Connection, type Socket } from "../src/connection.ts";

const limits: Limits = {
  maxSubscriptions: 20, maxConnectionsPerUser: 10, maxBufferedBytes: 1000, framesPerSecond: 10, frameBurst: 3, maxViolations: 2,
};

// Read through a function so earlier "is still null" assertions do not narrow the type.
const closeCode = (socket: { closed: { code?: number } | null }) => socket.closed?.code;

function fakeSocket() {
  const socket = {
    bufferedAmount: 0,
    readyState: 1,
    sent: [] as Record<string, unknown>[],
    closed: null as { code?: number; reason?: string } | null,
    send(data: string) {
      socket.sent.push(JSON.parse(data));
    },
    close(code?: number, reason?: string) {
      socket.closed = { code, reason };
      socket.readyState = 3;
    },
  };
  return socket satisfies Socket;
}

test("send serialises frames while the socket keeps up", () => {
  const socket = fakeSocket();
  const connection = new Connection(socket, { id: "1" }, limits);

  assert.equal(connection.send({ type: "pong" }), true);
  assert.deepEqual(socket.sent, [{ type: "pong" }]);
});

test("a consumer that falls too far behind is dropped instead of buffered forever", () => {
  const socket = fakeSocket();
  const drops: Array<[number, string]> = [];
  const connection = new Connection(socket, { id: "1" }, limits, { onDrop: (_c, code, reason) => drops.push([code, reason]) });

  socket.bufferedAmount = 1001;

  assert.equal(connection.send({ type: "message" }), false);
  assert.deepEqual(socket.closed, { code: CloseCode.SlowConsumer, reason: "slow consumer" });
  assert.deepEqual(drops, [[1013, "slow consumer"]]);
  assert.equal(connection.send({ type: "message" }), false, "and stays dropped");
  assert.equal(drops.length, 1);
  assert.deepEqual(socket.sent, []);
});

test("send reports false on a socket that is no longer open", () => {
  const socket = fakeSocket();
  socket.readyState = 3;

  assert.equal(new Connection(socket, { id: "1" }, limits).send({ type: "pong" }), false);
});

test("inbound frames: a burst is admitted, then the rate applies, then the offender is disconnected", () => {
  let now = 0;
  const socket = fakeSocket();
  const connection = new Connection(socket, { id: "1" }, limits, {}, () => now);

  assert.deepEqual([1, 2, 3].map(() => connection.admitFrame()), [true, true, true]);

  assert.equal(connection.admitFrame(), false);
  assert.deepEqual(socket.sent.at(-1), { type: "error", code: "rate_limited", message: "Too many frames; slow down." });

  now += 100; // one token at 10/s
  assert.equal(connection.admitFrame(), true);

  assert.equal(connection.admitFrame(), false, "second violation: still tolerated");
  assert.equal(socket.closed, null);
  assert.equal(connection.admitFrame(), false, "third violation: over maxViolations");
  assert.equal(closeCode(socket), CloseCode.RateLimited);
});

test("token lifetime: a warning before expiry, then the connection is closed", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const socket = fakeSocket();
    const connection = new Connection(socket, { id: "1" }, limits);
    connection.watchToken(10_000, 3000);

    mock.timers.tick(6999);
    assert.deepEqual(socket.sent, []);

    mock.timers.tick(1);
    assert.deepEqual(socket.sent, [{ type: "token_expiring", expires_in_ms: 3000 }]);

    mock.timers.tick(3000);
    assert.deepEqual(socket.closed, { code: CloseCode.TokenExpired, reason: "token expired" });
  } finally {
    mock.timers.reset();
  }
});

test("token lifetime: presenting a fresh token replaces the old deadline", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const socket = fakeSocket();
    const connection = new Connection(socket, { id: "1" }, limits);
    connection.watchToken(10_000, 3000);

    mock.timers.tick(8000);
    connection.watchToken(60_000, 3000);
    mock.timers.tick(10_000);
    assert.equal(socket.closed, null, "the first deadline no longer applies");

    mock.timers.tick(42_000);
    assert.equal(closeCode(socket), CloseCode.TokenExpired);
  } finally {
    mock.timers.reset();
  }
});

test("dispose cancels the token timers", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const socket = fakeSocket();
    const connection = new Connection(socket, { id: "1" }, limits);
    connection.watchToken(1000, 100);

    connection.dispose();
    mock.timers.tick(5000);

    assert.equal(socket.closed, null);
    assert.deepEqual(socket.sent, []);
  } finally {
    mock.timers.reset();
  }
});
