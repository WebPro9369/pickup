import type { ConnectionUser } from "./auth.ts";
import type { Limits } from "./config.ts";
import type { Subscriber } from "./hub.ts";

/** Close codes we use. 4xxx are application-defined; the browser client reacts to each. */
export const CloseCode = {
  /** Going away for a restart; reconnect. */
  ServiceRestart: 1012,
  /** The client is not reading fast enough; reconnect and resume. */
  SlowConsumer: 1013,
  /** The token expired; fetch a new one before reconnecting. */
  TokenExpired: 4401,
  /** The client sent too much; back off. */
  RateLimited: 4429,
} as const;

/** The parts of a `ws` WebSocket that Connection uses. Lets tests pass a fake. */
export interface Socket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

const OPEN = 1;

export interface ConnectionHooks {
  /** Called once, when the connection decides to close itself. */
  onDrop?(connection: Connection, code: number, reason: string): void;
}

/**
 * One browser tab's socket, plus the rules it has to follow:
 *
 *  - Backpressure. `ws.send` never blocks: if the browser stops reading, frames
 *    queue up in this process's memory. Past `maxBufferedBytes` we drop the
 *    connection rather than let one stalled tab grow without bound.
 *  - Inbound rate limit. A token bucket per connection; persistent offenders
 *    are disconnected.
 *  - Token lifetime. The connection is warned shortly before its token expires
 *    and closed when it does, unless the client presented a fresh one.
 */
export class Connection implements Subscriber {
  readonly user: ConnectionUser;
  readonly subscriptions = new Set<string>();
  private readonly socket: Socket;
  private readonly limits: Limits;
  private readonly hooks: ConnectionHooks;
  private readonly now: () => number;
  private tokens: number;
  private refilledAt: number;
  private violations = 0;
  private dropped = false;
  private warningTimer: NodeJS.Timeout | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;

  constructor(socket: Socket, user: ConnectionUser, limits: Limits, hooks: ConnectionHooks = {}, now: () => number = Date.now) {
    this.socket = socket;
    this.user = user;
    this.limits = limits;
    this.hooks = hooks;
    this.now = now;
    this.tokens = limits.frameBurst;
    this.refilledAt = now();
  }

  get label(): string {
    return this.user.name ?? `user ${this.user.id}`;
  }

  /** Queues a frame for the client. False if the connection is closed or was just dropped for being too slow. */
  send(frame: object): boolean {
    if (this.dropped || this.socket.readyState !== OPEN) return false;

    if (this.socket.bufferedAmount > this.limits.maxBufferedBytes) {
      this.drop(CloseCode.SlowConsumer, "slow consumer");
      return false;
    }

    this.socket.send(JSON.stringify(frame));
    return true;
  }

  /**
   * Accounts for one inbound frame. Returns false when the frame must be
   * ignored because the client is over its rate.
   */
  admitFrame(): boolean {
    const now = this.now();
    this.tokens = Math.min(this.limits.frameBurst, this.tokens + ((now - this.refilledAt) / 1000) * this.limits.framesPerSecond);
    this.refilledAt = now;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }

    this.violations += 1;
    if (this.violations > this.limits.maxViolations) {
      this.drop(CloseCode.RateLimited, "rate limited");
    } else {
      this.send({ type: "error", code: "rate_limited", message: "Too many frames; slow down." });
    }
    return false;
  }

  /**
   * (Re)starts the token clock: a warning `warningMs` before `expiresAt`, and
   * the axe at `expiresAt`. Called on connect and whenever the client presents
   * a fresh token.
   */
  watchToken(expiresAt: number, warningMs: number): void {
    this.clearTimers();
    const remaining = expiresAt - this.now();

    if (remaining > warningMs) {
      this.warningTimer = setTimeout(() => {
        this.send({ type: "token_expiring", expires_in_ms: Math.max(expiresAt - this.now(), 0) });
      }, remaining - warningMs);
      this.warningTimer.unref();
    }
    this.expiryTimer = setTimeout(() => this.drop(CloseCode.TokenExpired, "token expired"), Math.max(remaining, 0));
    this.expiryTimer.unref();
  }

  /** Closes the socket from our side and tells the owner why. Idempotent. */
  drop(code: number, reason: string): void {
    if (this.dropped) return;
    this.dropped = true;
    this.clearTimers();
    this.hooks.onDrop?.(this, code, reason);
    this.socket.close(code, reason);
  }

  /** Stops the timers. Call when the socket has closed for any reason. */
  dispose(): void {
    this.dropped = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    clearTimeout(this.warningTimer);
    clearTimeout(this.expiryTimer);
  }
}
