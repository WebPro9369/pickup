import { setTimeout as sleep } from "node:timers/promises";

/**
 * Token bucket. The bucket holds up to `burst` tokens and refills at
 * `perSecond`; every send takes one. An empty bucket makes callers wait their
 * turn rather than fail, so a backlog drains at the provider's pace.
 *
 * In-process: two notifier instances would each get the full allowance.
 */
export class RateLimiter {
  private tokens: number;
  private refilledAt: number;
  /** Tail of the queue of waiting callers; keeps them first come, first served. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly perSecond: number;
  private readonly burst: number;
  private readonly now: () => number;

  constructor(options: { perSecond: number; burst: number }, now: () => number = () => performance.now()) {
    this.perSecond = options.perSecond;
    this.burst = Math.max(options.burst, 1);
    this.now = now;
    this.tokens = this.burst;
    this.refilledAt = now();
  }

  /** Takes a token if one is available right now. */
  tryTake(): boolean {
    this.refill();
    if (this.tokens < 1) return false;

    this.tokens -= 1;
    return true;
  }

  /** Milliseconds until the next token, 0 if one is available. */
  waitMs(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.perSecond) * 1000);
  }

  /** Resolves once a token has been taken. Rejects with the signal's reason if aborted while waiting. */
  take(signal?: AbortSignal): Promise<void> {
    const turn = this.queue.then(async () => {
      while (!this.tryTake()) {
        await sleep(this.waitMs(), undefined, { signal });
      }
    });
    // A caller that gives up must not block the callers behind it.
    this.queue = turn.catch(() => {});
    return turn;
  }

  available(): number {
    this.refill();
    return Math.floor(this.tokens);
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.perSecond);
    this.refilledAt = now;
  }
}
