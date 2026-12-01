import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";

export const config: Config = {
  port: 0,
  internalToken: "test-internal-token",
  jwtSecret: "test-jwt-secret",
  heartbeatMs: 30_000,
  tokenWarningMs: 60_000,
  reconnectSpreadMs: 100,
  limits: { maxSubscriptions: 20, maxConnectionsPerUser: 10, maxBufferedBytes: 1024 * 1024, framesPerSecond: 1000, frameBurst: 1000, maxViolations: 20 },
  logger: false,
};

/** Boots the gateway on a random port. Remember to `await server.close()`. */
export async function startServer(overrides: Partial<Omit<Config, "limits">> & { limits?: Partial<Config["limits"]> } = {}) {
  const app = buildApp({ ...config, ...overrides, limits: { ...config.limits, ...overrides.limits } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;

  return {
    app,
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    close: () => app.close(),
  };
}

export function tokenFor(userId: string, options: jwt.SignOptions = { expiresIn: 60 }): string {
  return jwt.sign({ sub: userId, name: `User ${userId}` }, config.jwtSecret, { algorithm: "HS256", ...options });
}

export function publish(httpUrl: string, body: unknown, token: string = config.internalToken): Promise<Response> {
  return fetch(`${httpUrl}/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

type Frame = Record<string, unknown>;

/** A WebSocket client that queues incoming frames so tests can await them one by one. */
export class TestClient {
  private readonly queue: Frame[] = [];
  private readonly waiters: Array<(frame: Frame) => void> = [];
  readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    });
  }

  static connect(url: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const client = new TestClient(socket);
      socket.once("open", () => resolve(client));
      socket.once("error", reject);
    });
  }

  send(frame: unknown): void {
    this.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** Resolves with the next frame, or rejects if none arrives in time. */
  next(timeoutMs = 1000): Promise<Frame> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No frame received in time")), timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  /** Subscribes and returns the `subscribed` (or `error`) frame. Pass `resume` to say where a previous connection left off. */
  async subscribe(channel: string, resume?: { epoch: unknown; last_seq: unknown }): Promise<Frame> {
    this.send({ type: "subscribe", channel, ...resume });
    return this.next();
  }

  /** Resolves with the close code once the server (or anyone) closes the socket. */
  closed(timeoutMs = 2000): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Socket was not closed in time")), timeoutMs);
      this.socket.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.socket.readyState === WebSocket.CLOSED) return resolve();
      this.socket.once("close", () => resolve());
      this.socket.close();
    });
  }
}
