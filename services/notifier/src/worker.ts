import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { backoffDelay } from "./backoff.ts";
import type { CircuitBreaker } from "./circuitBreaker.ts";
import type { WorkerConfig } from "./config.ts";
import type { EmailProvider } from "./provider.ts";
import type { RateLimiter } from "./rateLimiter.ts";
import type { Notification, NotificationStore } from "./store.ts";

export interface WorkerDeps {
  config: WorkerConfig;
  store: NotificationStore;
  provider: EmailProvider;
  limiter: RateLimiter;
  breaker: CircuitBreaker;
  log: FastifyBaseLogger;
  random?: () => number;
}

/**
 * Drains the notification queue through the provider.
 *
 * One loop claims work; each claimed notification is then delivered
 * concurrently, up to `concurrency` at a time:
 *
 *   claim (lease) -> wait for a rate-limit token -> send (with timeout)
 *     ok        -> sent
 *     refused   -> retry with backoff, or failed once attempts run out
 *     timed out -> same as refused. NOTE: a timeout does not tell us whether
 *                  the e-mail went out, so this retry can deliver it twice.
 *
 * The loop sleeps until something could have changed: a new notification
 * (`nudge`), a delivery finishing, or the poll interval for retries coming due.
 */
export class DeliveryWorker {
  readonly id = `worker-${randomUUID().slice(0, 8)}`;
  private readonly deps: WorkerDeps;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private wake: (() => void) | null = null;
  /** A nudge that arrived while the loop was busy; makes the next sleep return at once. */
  private nudged = false;
  private loop: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.loop ??= this.run();
  }

  /** Wakes the loop now instead of at the next poll. Cheap; call it after enqueueing. */
  nudge(): void {
    this.nudged = true;
    this.wake?.();
  }

  /**
   * Stops claiming, lets sends that already reached the provider finish, and
   * hands back anything still waiting for a rate-limit token.
   */
  async stop(): Promise<void> {
    this.shutdown.abort();
    this.nudge();
    await this.loop;
    await Promise.allSettled(this.inFlight);
  }

  get active(): number {
    return this.inFlight.size;
  }

  /**
   * Claims and starts one batch. Returns how many notifications were claimed.
   * The loop calls this; tests call it directly and then `idle()`.
   */
  async tick(): Promise<number> {
    const { config, store, breaker } = this.deps;

    const slots = breaker.permits(config.concurrency - this.inFlight.size);
    if (slots <= 0) return 0;

    const batch = await store.claim(this.id, slots, config.leaseMs);
    for (const notification of batch) {
      // Counted from the moment of the claim, so a half-open breaker never lets a second trial slip in.
      breaker.begin();
      const delivery = this.deliver(notification)
        .catch((error: unknown) => {
          // Storage trouble mid-delivery. The lease will expire and the row will be picked up again.
          this.deps.log.error({ id: notification.id, err: error }, `delivery of ${notification.id} crashed: ${(error as Error).message}`);
        })
        .finally(() => {
          this.inFlight.delete(delivery);
          this.nudge();
        });
      this.inFlight.add(delivery);
    }
    return batch.length;
  }

  /** Resolves when no delivery is in flight. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
  }

  private async run(): Promise<void> {
    const { config, log, breaker } = this.deps;

    while (!this.shutdown.signal.aborted) {
      try {
        await this.tick();
      } catch (error) {
        log.error({ err: error }, `could not claim notifications: ${(error as Error).message}`);
      }

      // An open breaker knows exactly when it is worth looking again.
      const wait = breaker.state === "open" ? Math.max(breaker.retryInMs(), 50) : config.pollMs;
      await this.sleepUntilWoken(wait);
    }
  }

  private async sleepUntilWoken(maxMs: number): Promise<void> {
    if (this.shutdown.signal.aborted) return;
    if (this.nudged) {
      this.nudged = false;
      return;
    }

    const timer = new AbortController();
    const woken = new Promise<void>((resolve) => (this.wake = resolve));
    await Promise.race([woken, sleep(maxMs, undefined, { signal: timer.signal }).catch(() => {})]);
    this.wake = null;
    this.nudged = false;
    timer.abort();
  }

  private async deliver(notification: Notification): Promise<void> {
    const { config, store, provider, limiter, breaker, log } = this.deps;
    const { id, template, recipient, attempts } = notification;
    const what = `"${template}" to ${recipient.email}`;
    const fields = { id, template, to: recipient.email, attempt: attempts };

    try {
      await limiter.take(this.shutdown.signal);
    } catch {
      // Shutting down before we got a token: nothing was sent, so this try does not count.
      await store.release(id, this.id);
      return;
    }

    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const timeout = AbortSignal.timeout(config.providerTimeoutMs);

    try {
      const sent = await provider.send({ to: recipient.email, subject: notification.subject, body: notification.body }, timeout);
      breaker.success();

      if (await store.markSent(id, this.id, sent.providerMessageId)) {
        log.info({ ...fields, ms: elapsed(), providerMessageId: sent.providerMessageId }, `sent ${what} in ${elapsed()}ms (attempt ${attempts})`);
      } else {
        // We took longer than our lease and another worker picked this up in the meantime.
        log.warn(fields, `sent ${what}, but the lease was lost first - another worker may send it again`);
      }
    } catch (error) {
      breaker.failure();
      const reason = timeout.aborted ? "provider timeout" : (error as Error).message;

      if (attempts >= config.maxAttempts) {
        await store.markFailed(id, this.id, reason);
        log.error({ ...fields, reason }, `gave up on ${what} after ${attempts} attempts: ${reason}`);
        return;
      }

      const delayMs = backoffDelay(attempts, config.backoffBaseMs, config.backoffCapMs, this.deps.random);
      await store.retryLater(id, this.id, reason, delayMs);
      log.warn(
        { ...fields, reason, ms: elapsed(), retryInMs: delayMs },
        timeout.aborted
          ? `${what}: provider never answered after ${elapsed()}ms - delivery UNKNOWN, retrying in ${delayMs}ms`
          : `${what}: ${reason} - nothing sent, retrying in ${delayMs}ms`
      );
    }
  }
}
