import Fastify, { type FastifyInstance } from "fastify";
import { RequestLogController } from "./logging.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { isInternalRequest, verifyUserToken, type ConnectionUser } from "./auth.ts";
import { canSubscribe, isValidChannel } from "./channels.ts";
import type { Config } from "./config.ts";
import { Hub } from "./hub.ts";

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

type ClientFrame = { type?: unknown; channel?: unknown };

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function buildApp(config: Config, hub: Hub = new Hub()): FastifyInstance {
  const app = Fastify({ logger: config.logger, logController: new RequestLogController() });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const alive = new WeakSet<WebSocket>();

  app.get("/health", async () => ({ status: "ok", connections: sockets.clients.size, ...hub.stats() }));

  // Rails -> browsers. Answers with how many sockets the message was written to.
  app.post<{ Body: PublishBody }>("/publish", { schema: publishSchema }, async (request, reply) => {
    if (!isInternalRequest(request.headers.authorization, config.internalToken)) {
      app.log.warn("publish refused: wrong or missing internal token");
      return reply.code(401).send({ error: "unauthorized" });
    }

    const { channel, event, data = {} } = request.body;
    if (!isValidChannel(channel)) {
      app.log.warn({ channel }, `publish refused: "${channel}" is not a channel this gateway knows`);
      return reply.code(422).send({ error: "unknown_channel" });
    }

    const delivered = hub.publish(channel, event, data);
    // delivered === 0 is normal and worth seeing: it means nobody had the page open.
    app.log.info({ channel, event, delivered }, `publish ${event} -> ${channel} (${plural(delivered, "subscriber")})`);

    return { delivered };
  });

  // Browsers connect to ws://host/ws?token=<token issued by Rails>.
  app.server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const user = url.pathname === "/ws" ? verifyUserToken(url.searchParams.get("token"), config.jwtSecret) : null;

    if (!user) {
      app.log.warn({ path: url.pathname }, "ws upgrade refused: bad, missing or expired token");
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    sockets.handleUpgrade(request, socket, head, (ws) => handleConnection(ws, user));
  });

  function handleConnection(ws: WebSocket, user: ConnectionUser): void {
    const send = (frame: object) => ws.send(JSON.stringify(frame));
    const who = { userId: user.id, user: user.name };
    const name = user.name ?? `user ${user.id}`;
    alive.add(ws);

    app.log.info(
      { ...who, connections: sockets.clients.size },
      `ws connected: ${name} (${plural(sockets.clients.size, "connection")} open)`
    );

    ws.on("pong", () => alive.add(ws));

    ws.on("close", (code) => {
      hub.remove(ws);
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
      let frame: ClientFrame;
      try {
        frame = JSON.parse(raw.toString()) as ClientFrame;
      } catch {
        app.log.warn(who, `ws frame from ${name} ignored: not JSON`);
        return send({ type: "error", code: "bad_frame", message: "Frames must be JSON." });
      }

      const channel = typeof frame.channel === "string" ? frame.channel : "";

      switch (frame.type) {
        case "subscribe":
          if (!canSubscribe(user, channel)) {
            app.log.warn({ ...who, channel }, `ws subscribe refused for ${name}: ${channel || "(no channel)"}`);
            return send({ type: "error", code: "forbidden", channel, message: "You can't subscribe to this channel." });
          }
          hub.subscribe(ws, channel);
          app.log.info(
            { ...who, channel, subscribers: hub.subscriberCount(channel) },
            `ws subscribed: ${name} -> ${channel} (${plural(hub.subscriberCount(channel), "subscriber")})`
          );
          return send({ type: "subscribed", channel });
        case "unsubscribe":
          hub.unsubscribe(ws, channel);
          app.log.info({ ...who, channel }, `ws unsubscribed: ${name} -> ${channel}`);
          return send({ type: "unsubscribed", channel });
        case "ping":
          app.log.debug(who, `ws ping from ${name}`);
          return send({ type: "pong" });
        default:
          app.log.warn({ ...who, type: frame.type }, `ws frame from ${name} ignored: unknown type`);
          return send({ type: "error", code: "unknown_type", message: "Unknown frame type." });
      }
    });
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

  app.addHook("onClose", async () => {
    clearInterval(heartbeat);
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  });

  return app;
}
