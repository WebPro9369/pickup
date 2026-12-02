import assert from "node:assert/strict";
import { connect as connectSocket } from "node:net";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { config, publish, startServer, TestClient, tokenFor } from "./helpers.ts";

let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer();
});
after(() => server.close());

const connect = (userId = "1", target = server) => TestClient.connect(`${target.wsUrl}/ws?token=${tokenFor(userId)}`);
const say = async (channel: string, id: number, target = server) =>
  (await (await publish(target.httpUrl, { channel, event: "comment.created", data: { id } })).json()) as { seq: number; delivered: number };

// Each test uses its own channel so they cannot see each other's traffic.

test("a published message reaches subscribers of that channel only, numbered in order", async () => {
  const [onOne, alsoOnOne, onTwo] = await Promise.all([connect("1"), connect("2"), connect("3")]);
  const subscribed = await onOne.subscribe("event:101");
  assert.equal(subscribed.type, "subscribed");
  assert.equal(subscribed.seq, 0);
  assert.equal(typeof subscribed.epoch, "string");
  await alsoOnOne.subscribe("event:101");
  await onOne.next(); // presence: user 2 arrived
  await onTwo.subscribe("event:102");

  assert.deepEqual(await say("event:101", 9), { seq: 1, delivered: 2 });
  assert.deepEqual(await say("event:101", 10), { seq: 2, delivered: 2 });

  for (const client of [onOne, alsoOnOne]) {
    const first = await client.next();
    assert.deepEqual([first.type, first.channel, first.seq, first.event, first.data], ["message", "event:101", 1, "comment.created", { id: 9 }]);
    assert.equal((await client.next()).seq, 2);
  }
  await assert.rejects(onTwo.next(100), /No frame received/);

  await Promise.all([onOne.close(), alsoOnOne.close(), onTwo.close()]);
});

test("a client that reconnects is sent what it missed, then continues live", async () => {
  const first = await connect();
  const { epoch } = await first.subscribe("event:110");
  await say("event:110", 1);
  assert.equal((await first.next()).seq, 1);
  await first.close();

  await say("event:110", 2);
  await say("event:110", 3);

  const second = await connect();
  const subscribed = await second.subscribe("event:110", { epoch, last_seq: 1 });
  assert.equal(subscribed.seq, 3);
  assert.deepEqual([(await second.next()).seq, (await second.next()).seq], [2, 3]);

  await say("event:110", 4);
  assert.equal((await second.next()).seq, 4);
  await second.close();
});

test("a client that is already up to date gets no replay", async () => {
  const client = await connect();
  const { epoch } = await client.subscribe("event:111");
  await say("event:111", 1);
  await client.next();
  await client.close();

  const again = await connect();
  await again.subscribe("event:111", { epoch, last_seq: 1 });

  await assert.rejects(again.next(100), /No frame received/);
  await again.close();
});

test("a client whose position cannot be honoured is told to resync", async () => {
  await say("event:112", 1);
  const client = await connect();

  await client.subscribe("event:112", { epoch: "from-before-a-restart", last_seq: 1 });

  assert.deepEqual(await client.next(), { type: "resync", channel: "event:112" });
  await client.close();
});

test("presence: subscribers learn who is there and see others come and go", async () => {
  const maya = await connect("1");
  const leo = await connect("2");

  assert.deepEqual((await maya.subscribe("event:120")).members, [{ id: "1", name: "User 1" }]);
  assert.deepEqual((await leo.subscribe("event:120")).members, [{ id: "1", name: "User 1" }, { id: "2", name: "User 2" }]);
  assert.deepEqual(await maya.next(), { type: "presence", channel: "event:120", joined: [{ id: "2", name: "User 2" }], left: [], count: 2 });

  await leo.close();
  assert.deepEqual(await maya.next(), { type: "presence", channel: "event:120", joined: [], left: [{ id: "2", name: "User 2" }], count: 1 });
  await maya.close();
});

test("unsubscribing stops delivery", async () => {
  const client = await connect();
  await client.subscribe("event:130");
  client.send({ type: "unsubscribe", channel: "event:130" });
  assert.deepEqual(await client.next(), { type: "unsubscribed", channel: "event:130" });

  assert.equal((await say("event:130", 1)).delivered, 0);
  await client.close();
});

test("connections without a valid token are refused", async () => {
  for (const url of [`${server.wsUrl}/ws`, `${server.wsUrl}/ws?token=forged`, `${server.wsUrl}/elsewhere?token=${tokenFor("1")}`]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("unexpected-response", (_request, response) => resolve(response.statusCode));
      socket.once("open", () => reject(new Error("should not connect")));
      socket.once("error", () => resolve(undefined));
    });
    assert.equal(status, 401);
  }
});

test("subscribing to an unknown kind of channel is refused", async () => {
  const client = await connect();

  const frame = await client.subscribe("user:1");

  assert.equal(frame.type, "error");
  assert.equal(frame.code, "forbidden");
  await client.close();
});

test("malformed and unknown frames get an error, not a disconnect", async () => {
  const client = await connect();

  client.send("not json");
  assert.equal((await client.next()).code, "bad_frame");
  client.send({ type: "dance" });
  assert.equal((await client.next()).code, "unknown_type");
  client.send({ type: "ping" });
  assert.deepEqual(await client.next(), { type: "pong" });

  await client.close();
});

test("JSON that is not an object is refused as a frame, and the gateway carries on", async () => {
  const client = await connect();

  for (const notAFrame of ["null", "7", "\"subscribe\"", "[]", "true"]) {
    client.send(notAFrame);
    assert.equal((await client.next()).code, "bad_frame", notAFrame);
  }

  client.send({ type: "ping" });
  assert.deepEqual(await client.next(), { type: "pong" }, "the connection, and the process, survived");
  await client.close();
});

test("an upgrade request with an unparseable target is refused, and the gateway carries on", async () => {
  const { port } = new URL(server.httpUrl);

  const answer = await new Promise<string>((resolve, reject) => {
    const socket = connectSocket(Number(port), "127.0.0.1", () => {
      socket.write("GET // HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    });
    socket.once("data", (data) => resolve(data.toString()));
    socket.once("error", reject);
    socket.once("close", () => resolve(""));
  });

  assert.match(answer, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(`${server.httpUrl}/health`)).status, 200, "still serving");
});

test("a connection is closed with 4401 when its token expires", async () => {
  const client = await TestClient.connect(`${server.wsUrl}/ws?token=${tokenFor("1", { expiresIn: 1 })}`);
  await client.subscribe("event:140");

  assert.equal(await client.closed(), 4401);
});

test("a fresh token for the same user keeps the connection open; someone else's is refused", async () => {
  const client = await TestClient.connect(`${server.wsUrl}/ws?token=${tokenFor("1", { expiresIn: 1 })}`);

  client.send({ type: "auth", token: tokenFor("2") });
  assert.equal((await client.next()).code, "unauthorized");

  client.send({ type: "auth", token: tokenFor("1", { expiresIn: 60 }) });
  const answer = await client.next();
  assert.equal(answer.type, "authenticated");
  assert.ok((answer.expires_in_ms as number) > 50_000);

  await new Promise((resolve) => setTimeout(resolve, 1200)); // past the first token's expiry
  client.send({ type: "ping" });
  assert.deepEqual(await client.next(), { type: "pong" });
  await client.close();
});

test("limits: subscriptions per connection and connections per user", async () => {
  const limited = await startServer({ limits: { maxSubscriptions: 2, maxConnectionsPerUser: 1 } });
  try {
    const client = await connect("1", limited);
    await client.subscribe("event:1");
    await client.subscribe("event:2");
    assert.equal((await client.subscribe("event:3")).code, "too_many_subscriptions");
    assert.equal((await client.subscribe("event:2")).type, "subscribed", "re-subscribing is not a new subscription");

    const status = await new Promise<number | undefined>((resolve) => {
      const socket = new WebSocket(`${limited.wsUrl}/ws?token=${tokenFor("1")}`);
      socket.once("unexpected-response", (_request, response) => resolve(response.statusCode));
      socket.once("open", () => resolve(101));
    });
    assert.equal(status, 429, "a second connection for the same user");

    const someoneElse = await connect("2", limited);
    await someoneElse.close();
    await client.close();
  } finally {
    await limited.close();
  }
});

test("limits: a client that floods frames is told to slow down, then disconnected", async () => {
  const strict = await startServer({ limits: { framesPerSecond: 0.001, frameBurst: 2, maxViolations: 1 } });
  try {
    const client = await connect("1", strict);
    for (let i = 0; i < 4; i += 1) client.send({ type: "ping" });

    assert.deepEqual([(await client.next()).type, (await client.next()).type], ["pong", "pong"]);
    assert.equal((await client.next()).code, "rate_limited");
    assert.equal(await client.closed(), 4429);
  } finally {
    await strict.close();
  }
});

test("shutdown asks clients to reconnect, then closes them with 1012", async () => {
  const leaving = await startServer();
  const client = await connect("1", leaving);
  await client.subscribe("event:1");

  const closed = client.closed();
  await leaving.close();

  const frame = await client.next();
  assert.equal(frame.type, "reconnect");
  assert.ok((frame.after_ms as number) >= 0 && (frame.after_ms as number) <= 100);
  assert.equal(await closed, 1012);
});

test("publish requires the internal token and validates its input", async () => {
  assert.equal((await publish(server.httpUrl, { channel: "event:1", event: "x" }, "wrong-token")).status, 401);
  assert.equal((await publish(server.httpUrl, { event: "x" })).status, 400);
  assert.equal((await publish(server.httpUrl, { channel: "nonsense", event: "x" })).status, 422);
});

test("health is public; stats need the internal token", async () => {
  const client = await connect();
  await client.subscribe("event:150");

  const health = (await (await fetch(`${server.httpUrl}/health`)).json()) as Record<string, unknown>;
  assert.equal(health.status, "ok");
  assert.ok((health.connections as number) >= 1);

  assert.equal((await fetch(`${server.httpUrl}/stats`)).status, 401);
  const stats = (await (await fetch(`${server.httpUrl}/stats`, { headers: { Authorization: `Bearer ${config.internalToken}` } })).json()) as Record<string, unknown>;
  assert.equal(typeof stats.epoch, "string");
  assert.equal(typeof stats.resyncs, "number");
  await client.close();
});
