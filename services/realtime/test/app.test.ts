import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { publish, startServer, TestClient, tokenFor } from "./helpers.ts";

let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer();
});
after(() => server.close());

const connect = (userId = "1") => TestClient.connect(`${server.wsUrl}/ws?token=${tokenFor(userId)}`);

test("a published message reaches subscribers of that channel only", async () => {
  const [onOne, alsoOnOne, onTwo] = await Promise.all([connect("1"), connect("2"), connect("3")]);
  assert.deepEqual(await onOne.subscribe("event:1"), { type: "subscribed", channel: "event:1" });
  await alsoOnOne.subscribe("event:1");
  await onTwo.subscribe("event:2");

  const response = await publish(server.httpUrl, { channel: "event:1", event: "comment.created", data: { id: 9 } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { delivered: 2 });
  for (const client of [onOne, alsoOnOne]) {
    const frame = await client.next();
    assert.equal(frame.type, "message");
    assert.equal(frame.channel, "event:1");
    assert.equal(frame.event, "comment.created");
    assert.deepEqual(frame.data, { id: 9 });
  }
  await assert.rejects(onTwo.next(100), /No frame received/);

  await Promise.all([onOne.close(), alsoOnOne.close(), onTwo.close()]);
});

test("a closed connection stops counting as a subscriber", async () => {
  const client = await connect();
  await client.subscribe("event:5");
  await client.close();

  // The server learns about the close asynchronously.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const response = await publish(server.httpUrl, { channel: "event:5", event: "roster.changed" });

  assert.deepEqual(await response.json(), { delivered: 0 });
});

test("unsubscribing stops delivery", async () => {
  const client = await connect();
  await client.subscribe("event:6");
  client.send({ type: "unsubscribe", channel: "event:6" });
  assert.deepEqual(await client.next(), { type: "unsubscribed", channel: "event:6" });

  const response = await publish(server.httpUrl, { channel: "event:6", event: "roster.changed" });

  assert.deepEqual(await response.json(), { delivered: 0 });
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

test("publish requires the internal token", async () => {
  const response = await publish(server.httpUrl, { channel: "event:1", event: "x" }, "wrong-token");

  assert.equal(response.status, 401);
});

test("publish validates its input", async () => {
  assert.equal((await publish(server.httpUrl, { event: "x" })).status, 400);
  assert.equal((await publish(server.httpUrl, { channel: "nonsense", event: "x" })).status, 422);
});

test("health reports connection counts", async () => {
  const client = await connect();
  await client.subscribe("event:7");

  const body = (await (await fetch(`${server.httpUrl}/health`)).json()) as Record<string, unknown>;

  assert.equal(body.status, "ok");
  assert.equal(body.connections, 1);
  assert.equal(body.subscriptions, 1);
  await client.close();
});
