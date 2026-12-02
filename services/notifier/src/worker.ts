import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { backoffDelay } from "./backoff.ts";
import type { SharedCircuitBreaker } from "./circuitBreaker.ts";
import type { WorkerConfig } from "./config.ts";
import { ProviderError, type EmailProvider } from "./provider.ts";
import type { SharedRateLimiter } from "./rateLimiter.ts";
import type { Notification, NotificationStore, Verification } from "./store.ts";

export interface WorkerDeps {
  config: WorkerConfig;
  store: NotificationStore;
  provider: EmailProvider;
  limiter: SharedRateLimiter;
  breaker: SharedCircuitBreaker;
  log: FastifyBaseLogger;
  /** Called when something was written that the webhook dispatcher should pick up. */
  onEvent?: () => void;
  random?: () => number;
  /** Stable name for this instance, used in leases and logs. */
  id?: string;
}

/**
 * Drains the notification queue through the provider, and finds out what
 * became of sends whose outcome it does not know.
 *
 * Each pass of the loop does two things with its free slots:
 *
 *  1. VERIFY. Notifications whose fate is unknown (a send that timed out, a
 *     worker that died mid-send) or whose receipt is overdue are looked up at
 *     the provider. Lookups have no side effects and cost no send allowance.
 *
 *  2. SEND. For the due notifications it asks the shared circuit breaker how
 *     many sends may start, takes that many tokens from the shared rate
 *     limiter, and claims exactly that many rows - so nothing is ever claimed
 *     and then left waiting. Each claimed e-mail is sent with a timeout:
 *
 *       accepted      -> sent; delivery is confirmed later by receipt or lookup
 *       temporary     -> retry with backoff, or failed once attempts run out
 *       rate_limited  -> everyone backs off; the try is not held against the e-mail
 *       permanent     -> failed at once; retrying cannot help
 *       unknown       -> verifying. NOT retried: we might send it twice.
 *
 * The loop sleeps until something could have changed: a new notification
 * (`nudge`), a delivery finishing, or the earliest of the poll interval, the
 * limiter's next token and the breaker's cooldown.
 */
export class DeliveryWorker {
  readonly id: string;
  private readonly deps: WorkerDeps;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private wake: (() => void) | null = null;
  /** A nudge that arrived while the loop was busy; makes the next sleep return at once. */
  private nudged = false;
  /** Set by a pass that was held back by the limiter or the breaker: when to look again. */
  private retryInMs: number | null = null;
  private loop: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.deps = deps;
    this.id = deps.id ?? `worker-${randomUUID().slice(0, 8)}`;
  }

  start(): void {
    this.loop ??= this.run();
  }

  /** Wakes the loop now instead of at the next poll. Cheap; call it after enqueueing. */
  nudge(): void {
    this.nudged = true;
    this.wake?.();
  }

  /** Stops claiming and waits for everything already with the provider to finish. */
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
   * One pass: start verifications, then sends. Returns how many notifications
   * were picked up. The loop calls this; tests call it directly, then `idle()`.
   */
  async tick(): Promise<number> {
    const { config, store, breaker, limiter } = this.deps;
    this.retryInMs = null;

    let free = config.concurrency - this.inFlight.size;
    if (free <= 0) return 0;

    const verifications = await store.claimForVerification(this.id, free, config.leaseMs);
    for (const notification of verifications) this.track(notification.id, this.verify(notification));
    free -= verifications.length;

    const due = free > 0 ? await store.dueCount(free) : 0;
    if (due === 0) return verifications.length;

    const permit = await breaker.permits(due, this.id);
    if (permit.permits === 0) {
      this.retryInMs = permit.retryInMs;
      return verifications.length;
    }

    let batch: Notification[] = [];
    try {
      const grant = await limiter.acquire(permit.permits);
      if (grant.granted < permit.permits) this.retryInMs = grant.retryInMs;

      batch = await store.claim(this.id, grant.granted, config.leaseMs);
      // Another instance may have claimed the rows we were counting on.
      if (batch.length < grant.granted) await limiter.refund(grant.granted - batch.length);
    } finally {
      // We hold the breaker's only trial. If nothing is going out after all - no tokens,
      // no rows, or one of the calls above threw - give it back, or nobody sends until it times out.
      if (permit.trial && batch.length === 0) await breaker.abandonTrial(this.id).catch(() => {});
    }

    for (const notification of batch) this.track(notification.id, this.deliver(notification));
    return verifications.length + batch.length;
  }

  /** Resolves when nothing is in flight. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
  }

  private track(id: string, work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => {
        // Storage trouble mid-flight. The lease will expire and the row will be looked at again.
        this.deps.log.error({ id, err: error }, `work on ${id} crashed: ${(error as Error).message}`);
      })
      .finally(() => {
        this.inFlight.delete(tracked);
        this.nudge();
      });
    this.inFlight.add(tracked);
  }

  private async run(): Promise<void> {
    const { config, log } = this.deps;

    while (!this.shutdown.signal.aborted) {
      try {
        await this.tick();
      } catch (error) {
        log.error({ err: error }, `worker pass failed: ${(error as Error).message}`);
      }
      // Held back by the limiter or breaker: they said exactly when it is worth looking again.
      await this.sleepUntilWoken(this.retryInMs === null ? config.pollMs : Math.min(Math.max(this.retryInMs, 20), config.pollMs));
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

  // --- Sending ---------------------------------------------------------------

  private async deliver(notification: Notification): Promise<void> {
    const { config, store, provider, breaker, log } = this.deps;
    const { id, template, recipient, attempts } = notification;
    const what = `"${template}" to ${recipient.email}`;
    const fields = { id, template, to: recipient.email, attempt: attempts };
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);

    let messageId: string;
    try {
      const email = { to: recipient.email, subject: notification.subject, body: notification.body, reference: id };
      messageId = (await provider.send(email, AbortSignal.timeout(config.providerTimeoutMs))).id;
    } catch (error) {
      return this.sendFailed(notification, error, elapsed());
    }

    await breaker.success(this.id);
    if (await store.markSent(id, this.id, messageId, config.receiptTimeoutMs)) {
      this.deps.onEvent?.();
      log.info({ ...fields, ms: elapsed(), providerMessageId: messageId }, `sent ${what} in ${elapsed()}ms (attempt ${attempts})`);
    } else {
      // Either the receipt beat us to it (fine), or our lease ran out and the row was handed to a verifier (also fine: it will find this message).
      log.debug(fields, `sent ${what}, but the row had already moved on`);
    }
  }

  private async sendFailed(notification: Notification, error: unknown, elapsedMs: number): Promise<void> {
    const { config, store, limiter, breaker, log } = this.deps;
    const { id, template, recipient, attempts } = notification;
    const what = `"${template}" to ${recipient.email}`;
    const fields = { id, template, to: recipient.email, attempt: attempts, ms: elapsedMs };
    const failure = error instanceof ProviderError ? error : new ProviderError("unknown", (error as Error).message);

    switch (failure.kind) {
      case "rate_limited": {
        // Not this e-mail's fault, and not a sign the provider is unhealthy: slow everyone down instead.
        const waitMs = failure.retryAfterMs ?? 1000;
        await limiter.penalize(waitMs);
        // If this was the breaker's trial send, it proved nothing either way: hand the trial back.
        await breaker.abandonTrial(this.id);
        await store.retryLater(id, this.id, failure.message, waitMs, { refundAttempt: true });
        log.warn({ ...fields, retryInMs: waitMs }, `${what}: ${failure.message} - all sending paused for ${waitMs}ms`);
        return;
      }

      case "permanent":
        // The provider is evidently up; it just will not take this one.
        await breaker.success(this.id);
        await store.markFailed(id, this.id, failure.message);
        this.deps.onEvent?.();
        log.error({ ...fields, reason: failure.message }, `gave up on ${what}: ${failure.message}`);
        return;

      case "temporary": {
        await breaker.failure(this.id);
        if (attempts >= config.maxAttempts) {
          await store.markFailed(id, this.id, failure.message);
          this.deps.onEvent?.();
          log.error({ ...fields, reason: failure.message }, `gave up on ${what} after ${attempts} attempts: ${failure.message}`);
          return;
        }
        const delayMs = backoffDelay(attempts, config.backoffBaseMs, config.backoffCapMs, this.deps.random);
        await store.retryLater(id, this.id, failure.message, delayMs);
        log.warn({ ...fields, reason: failure.message, retryInMs: delayMs }, `${what}: ${failure.message} - nothing sent, retrying in ${delayMs}ms`);
        return;
      }

      case "unknown":
        // It may have gone out. Do not retry: wait until the provider's search can be trusted, then ask.
        await breaker.failure(this.id);
        await store.markUnknown(id, this.id, failure.message, Math.max(config.lookupSlaMs - elapsedMs, 0));
        log.warn({ ...fields, reason: failure.message }, `${what}: ${failure.message} after ${elapsedMs}ms - delivery UNKNOWN, will ask the provider`);
        return;
    }
  }

  // --- Verifying -------------------------------------------------------------

  private async verify(notification: Verification): Promise<void> {
    try {
      if (notification.status === "sent") await this.checkOverdueReceipt(notification);
      else await this.resolveUnknownSend(notification);
    } catch (error) {
      // The lookup itself failed. Reads are harmless to repeat; come back shortly.
      const delayMs = Math.max(backoffDelay(3, this.deps.config.backoffBaseMs, this.deps.config.backoffCapMs, this.deps.random), 250);
      await this.deps.store.verifyLater(notification.id, this.id, delayMs);
      this.deps.log.warn({ id: notification.id, retryInMs: delayMs }, `could not ask the provider about ${notification.id}: ${(error as Error).message}`);
    }
  }

  /** Was a send of unknown outcome accepted or not? */
  private async resolveUnknownSend(notification: Verification): Promise<void> {
    const { config, store, provider, log } = this.deps;
    const { id, template, recipient, attempts } = notification;
    const what = `"${template}" to ${recipient.email}`;
    const fields = { id, template, to: recipient.email, attempt: attempts };

    const [found, ...extras] = await provider.search(id);

    if (found) {
      if (extras.length > 0) log.error({ ...fields, copies: extras.length + 1 }, `${what} exists ${extras.length + 1} times at the provider`);

      if (found.status === "accepted") {
        if (await store.markSent(id, this.id, found.id, config.receiptTimeoutMs)) this.deps.onEvent?.();
        log.info({ ...fields, providerMessageId: found.id }, `${what}: the provider did accept it (attempt ${attempts})`);
      } else {
        await this.settle(notification, found.id, found.status, found.settledAt, found.bounceReason);
      }
      return;
    }

    // Not found - but the search lags. Only once the provider's promised delay has passed does "not found" mean "not sent".
    const remainingMs = config.lookupSlaMs - notification.attempt_age_ms;
    if (remainingMs > 0) {
      await store.verifyLater(id, this.id, remainingMs);
      return;
    }

    const reason = "provider never received it";
    if (attempts >= config.maxAttempts) {
      await store.markFailed(id, this.id, reason);
      this.deps.onEvent?.();
      log.error({ ...fields, reason }, `gave up on ${what} after ${attempts} attempts: ${reason}`);
      return;
    }
    const delayMs = backoffDelay(attempts, config.backoffBaseMs, config.backoffCapMs, this.deps.random);
    await store.retryLater(id, this.id, reason, delayMs);
    log.warn({ ...fields, retryInMs: delayMs }, `${what}: ${reason} - safe to retry, in ${delayMs}ms`);
  }

  /** Accepted a while ago and no receipt yet: ask. */
  private async checkOverdueReceipt(notification: Verification): Promise<void> {
    const { config, store, provider, log } = this.deps;
    const { id, template, recipient } = notification;
    const what = `"${template}" to ${recipient.email}`;

    const message = await provider.get(notification.provider_message_id!);

    if (message && message.status !== "accepted") {
      await this.settle(notification, message.id, message.status, message.settledAt, message.bounceReason);
      return;
    }

    const waited = notification.sent_age_ms ?? 0;
    if (!message || waited >= config.receiptGiveUpMs) {
      // Leave it as `sent`: accepted by the provider, final outcome unconfirmed.
      await store.verifyLater(id, this.id, null, message ? "delivery never confirmed" : "provider no longer knows this message");
      log.warn({ id }, `${what}: stopped waiting for a delivery confirmation`);
      return;
    }
    // Still in transit. Ask less and less often.
    await store.verifyLater(id, this.id, Math.min(Math.max(waited, config.receiptTimeoutMs), config.backoffCapMs));
  }

  private async settle(notification: Verification, providerMessageId: string, status: "delivered" | "bounced", settledAt: string | null, reason: string | null): Promise<void> {
    const { store, log } = this.deps;
    const result = await store.applyOutcome({
      status,
      providerMessageId,
      reference: notification.id,
      occurredAt: settledAt ? new Date(settledAt) : undefined,
      reason,
    });
    if (result === "applied") {
      this.deps.onEvent?.();
      log.info({ id: notification.id, providerMessageId }, `"${notification.template}" to ${notification.recipient.email}: ${status} (we asked)`);
    }
  }
}
