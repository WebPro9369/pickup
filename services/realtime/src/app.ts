import Fastify, { type FastifyInstance } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { isInternalRequest, verifyUserToken, type VerifiedToken } from "./auth.ts";
import { resolveChannel } from "./channels.ts";
import type { Config } from "./config.ts";
import { CloseCode, Connection } from "./connection.ts";
import { Hub, messageFrame, type Resume } from "./hub.ts";
import { RequestLogController } from "./logging.ts";

interface PublishBody {
  channel: string;
  event: string;
  data?: unknown;
}

const publishSchema = {
  body: {
    type: "object",
    required: ["channel", "event"],
    additionalProperties: false,
    properties: {
      channel: { type: "string", minLength: 1, maxLength: 200 },
      event: { type: "string", minLength: 1, maxLength: 100 },
      data: {},
    },
  },
};

type ClientFrame = { type?: unknown; channel?: unknown; token?: unknown; epoch?: unknown; last_seq?: unknown };

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function buildApp(config: Config, hub: Hub = new Hub()): FastifyInstance {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const alive = new WeakSet<WebSocket>();
  const connectionsByUser = new Map<string, number>();
  const counters = { slow_consumers_dropped: 0, rate_limited_dropped: 0, tokens_expired: 0, replays: 0, resyncs: 0 };

  app.get("/health", async () => ({ status: "ok", connections: sockets.clients.size, ...hub.stats() }));

  // Operational counters. Internal only: it reveals who is connected.
  app.get("/stats", async (request, reply) => {
    if (!isInternalRequest(request.headers.authorization, config.internalToken)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    return { epoch: hub.history.epoch, connections: sockets.clients.size, users: connectionsByUser.size, ...hub.stats(), ...counters };
  });

  // Rails -> browsers. Answers with the message's sequence number on its channel
  // and how many sockets it was written to.
  app.post<{ Body: PublishBody }>("/publish", { schema: publishSchema }, async (request, reply) => {
    if (!isInternalRequest(request.headers.authorization, config.internalToken)) {
      app.log.warn("publish refused: wrong or missing internal token");
      return reply.code(401).send({ error: "unauthorized" });
    }

    const { channel: name, event, data = {} } = request.body;
    const channel = resolveChannel(name);
    if (!channel) {
      app.log.warn({ channel: name }, `publish refused: "${name}" is not a channel this gateway knows`);
      return reply.code(422).send({ error: "unknown_channel" });
    }

    const { seq, delivered } = hub.publish(channel, event, data);
    // delivered === 0 is normal and worth seeing: it means nobody had the page open.
    app.log.info({ channel: name, event, seq, delivered }, `publish ${event} -> ${name} #${seq} (${plural(delivered, "subscriber")})`);

    return { seq, delivered };
  });

  // Browsers connect to ws://host/ws?token=<token issued by Rails>.
  app.server.on("upgrade", (request, socket, head) => {
    const refuse = (status: string, why: string) => {
      app.log.warn({ url: request.url }, `ws upgrade refused: ${why}`);
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    // This runs before any authentication, on whatever a stranger sent. Nothing
    // here may throw: an exception in an event listener takes the process down.
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      return refuse("400 Bad Request", "unparseable request target");
    }
    const verified = url.pathname === "/ws" ? verifyUserToken(url.searchParams.get("token"), config.jwtSecret) : null;

    if (!verified) return refuse("401 Unauthorized", "bad, missing or expired token");
    if ((connectionsByUser.get(verified.user.id) ?? 0) >= config.limits.maxConnectionsPerUser) {
      return refuse("429 Too Many Requests", `user ${verified.user.id} already has ${config.limits.maxConnectionsPerUser} connections`);
    }

    sockets.handleUpgrade(request, socket, head, (ws) => handleConnection(ws, verified));
  });

  function handleConnection(ws: WebSocket, verified: VerifiedToken): void {
    const { user } = verified;
    const who = { userId: user.id, user: user.name };

    const connection = new Connection(ws, user, config.limits, {
      onDrop(_connection, code, reason) {
        if (code === CloseCode.SlowConsumer) counters.slow_consumers_dropped += 1;
        if (code === CloseCode.RateLimited) counters.rate_limited_dropped += 1;
        if (code === CloseCode.TokenExpired) counters.tokens_expired += 1;
        app.log.warn({ ...who, code }, `ws dropping ${connection.label}: ${reason}`);
      },
    });
    const name = connection.label;

    alive.add(ws);
    connectionsByUser.set(user.id, (connectionsByUser.get(user.id) ?? 0) + 1);
    connection.watchToken(verified.expiresAt, config.tokenWarningMs);

    app.log.info(
      { ...who, connections: sockets.clients.size },
      `ws connected: ${name} (${plural(sockets.clients.size, "connection")} open)`
    );

    ws.on("pong", () => alive.add(ws));

    ws.on("close", (code) => {
      connection.dispose();
      hub.remove(connection);
      const remaining = (connectionsByUser.get(user.id) ?? 1) - 1;
      if (remaining > 0) connectionsByUser.set(user.id, remaining);
      else connectionsByUser.delete(user.id);

      app.log.info(
        { ...who, code, connections: sockets.clients.size },
        `ws disconnected: ${name}, code ${code} (${plural(sockets.clients.size, "connection")} open)`
      );
    });

    ws.on("error", (error) => {
      app.log.warn({ ...who, err: error.message }, `ws error for ${name}, dropping the connection: ${error.message}`);
      ws.terminate();
    });

    ws.on("message", (raw) => {
      if (!connection.admitFrame()) return;

      let frame: ClientFrame;
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        // `null`, `7` and `"hi"` are valid JSON too. Only an object can be a frame.
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new SyntaxError("not an object");
        frame = parsed as ClientFrame;
      } catch {
        app.log.warn(who, `ws frame from ${name} ignored: not a JSON object`);
        return void connection.send({ type: "error", code: "bad_frame", message: "Frames must be JSON objects." });
      }

      try {
        handleFrame(connection, frame);
      } catch (error) {
        // A bug in frame handling must cost one client an error, not everyone their connection.
        app.log.error({ ...who, err: error }, `ws frame from ${name} failed: ${(error as Error).message}`);
        connection.send({ type: "error", code: "internal_error", message: "That frame could not be handled." });
      }
    });
  }

  function handleFrame(connection: Connection, frame: ClientFrame): void {
    const { user } = connection;
    const who = { userId: user.id, user: user.name };
    const name = connection.label;

    switch (frame.type) {
      case "subscribe":
        return subscribe(connection, frame);
      case "unsubscribe": {
        const channel = typeof frame.channel === "string" ? frame.channel : "";
        hub.unsubscribe(connection, channel);
        connection.subscriptions.delete(channel);
        app.log.info({ ...who, channel }, `ws unsubscribed: ${name} -> ${channel}`);
        return void connection.send({ type: "unsubscribed", channel });
      }
      case "auth":
        return reauthenticate(connection, frame);
      case "ping":
        app.log.debug(who, `ws ping from ${name}`);
        return void connection.send({ type: "pong" });
      default:
        app.log.warn({ ...who, type: frame.type }, `ws frame from ${name} ignored: unknown type`);
        return void connection.send({ type: "error", code: "unknown_type", message: "Unknown frame type." });
    }
  }

  function subscribe(connection: Connection, frame: ClientFrame): void {
    const { user } = connection;
    const who = { userId: user.id, user: user.name };
    const name = typeof frame.channel === "string" ? frame.channel : "";
    const channel = resolveChannel(name);

    if (!channel || !channel.kind.authorize(user, channel.params)) {
      app.log.warn({ ...who, channel: name }, `ws subscribe refused for ${connection.label}: ${name || "(no channel)"}`);
      return void connection.send({ type: "error", code: "forbidden", channel: name, message: "You can't subscribe to this channel." });
    }
    if (!connection.subscriptions.has(name) && connection.subscriptions.size >= config.limits.maxSubscriptions) {
      return void connection.send({ type: "error", code: "too_many_subscriptions", channel: name, message: "Unsubscribe from something first." });
    }

    // A client that was connected before says where it left off.
    const resume: Resume | undefined =
      typeof frame.epoch === "string" && Number.isInteger(frame.last_seq) ? { epoch: frame.epoch, lastSeq: frame.last_seq as number } : undefined;

    // No awaits between here and the last send below: nothing can be published
    // in between, so the replay and the live stream join without a gap or a duplicate.
    const subscription = hub.subscribe(connection, channel, resume);
    connection.subscriptions.add(name);

    connection.send({
      type: "subscribed",
      channel: name,
      epoch: subscription.epoch,
      seq: subscription.seq,
      ...(subscription.members ? { members: subscription.members } : {}),
    });

    let resumed = "";
    if (subscription.replay === "resync") {
      counters.resyncs += 1;
      connection.send({ type: "resync", channel: name });
      resumed = ", told to resync";
    } else if (subscription.replay) {
      if (subscription.replay.length > 0) counters.replays += 1;
      for (const message of subscription.replay) connection.send(messageFrame(name, message));
      resumed = `, replayed ${plural(subscription.replay.length, "message")}`;
    }

    app.log.info(
      { ...who, channel: name, seq: subscription.seq, subscribers: hub.subscriberCount(name) },
      `ws subscribed: ${connection.label} -> ${name} at #${subscription.seq} (${plural(hub.subscriberCount(name), "subscriber")})${resumed}`
    );
  }

  // A long-lived tab swaps its token for a fresh one without reconnecting.
  function reauthenticate(connection: Connection, frame: ClientFrame): void {
    const verified = typeof frame.token === "string" ? verifyUserToken(frame.token, config.jwtSecret) : null;

    // The new token must be for the same person: a socket never changes hands.
    if (!verified || verified.user.id !== connection.user.id) {
      app.log.warn({ userId: connection.user.id }, `ws auth refused for ${connection.label}: bad token or different user`);
      return void connection.send({ type: "error", code: "unauthorized", message: "That token is not valid for this connection." });
    }

    connection.watchToken(verified.expiresAt, config.tokenWarningMs);
    connection.send({ type: "authenticated", expires_in_ms: Math.max(verified.expiresAt - Date.now(), 0) });
  }

  // Drop connections that silently went away (closed laptop, lost Wi-Fi).
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!alive.has(ws)) {
        app.log.warn("ws terminated: no answer to the last heartbeat");
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
  }, config.heartbeatMs);
  heartbeat.unref();

  // Graceful shutdown: tell every client when to come back (spread out, so the
  // next instance is not hit by all of them at once), then close.
  //
  // This has to be `preClose`: the HTTP server will not finish closing while
  // upgraded sockets are still open, and `onClose` only runs after it has.
  app.addHook("preClose", async () => {
    clearInterval(heartbeat);
    for (const ws of sockets.clients) {
      const afterMs = Math.round(Math.random() * config.reconnectSpreadMs);
      try {
        ws.send(JSON.stringify({ type: "reconnect", after_ms: afterMs }));
      } catch {
        // Already gone.
      }
      ws.close(CloseCode.ServiceRestart, "service restart");
    }
    // Give the closing handshakes a moment, then cut off whatever is left.
    const deadline = Date.now() + 500;
    while (sockets.clients.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  });

  return app;
}
