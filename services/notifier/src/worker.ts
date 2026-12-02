import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { backoffDelay } from "./backoff.ts";
import { CHANNELS, type Channel } from "./channels.ts";
import type { SharedCircuitBreaker } from "./circuitBreaker.ts";
import type { MaintenanceConfig, WorkerConfig } from "./config.ts";
import { ProviderError, type Provider, type ProviderMessage } from "./provider.ts";
import type { SharedRateLimiter } from "./rateLimiter.ts";
import type { Delivery, NotificationStore, Verification } from "./store.ts";

export interface WorkerDeps {
  config: WorkerConfig;
  maintenance: MaintenanceConfig;
  store: NotificationStore;
  provider: Provider;
  /** One shared allowance per channel. */
  limiters: Record<Channel, SharedRateLimiter>;
  /** One shared breaker per channel. */
  breakers: Record<Channel, SharedCircuitBreaker>;
  log: FastifyBaseLogger;
  /** Called when something was written that the webhook dispatcher should pick up. */
  onEvent?: () => void;
  random?: () => number;
  /** Stable name for this instance, used in leases and logs. */
  id?: string;
}

// How many overdue fallbacks, and how many digest buckets, one pass deals with.
// Both are cheap (no provider call), so these are generous.
const ESCALATION_BATCH = 50;
const DIGEST_BATCH = 50;
const PURGE_TASK = "purge";
// How often an instance bothers to ask whether housekeeping is due.
const MAINTENANCE_CHECK_MS = 30_000;

/**
 * Carries out notification plans: starts fallback channels when they are due,
 * finds out what became of sends whose outcome it does not know, drains the
 * delivery queue through the provider, and tidies up now and then.
 *
 * Each pass of the loop:
 *
 *  0. RELEASE. Digest buckets whose window has closed (or that are full) are
 *     turned into something to send: the notification itself if it was alone,
 *     one digest if there were several.
 *
 *  1. ESCALATE. Notifications whose current channel has had its time without
 *     delivering get their next channel started (in the database only).
 *
 *  2. VERIFY. Deliveries whose fate is unknown (a send that timed out, a worker
 *     that died mid-send) or whose receipt is overdue are looked up at the
 *     provider. Lookups have no side effects and cost no send allowance.
 *
 *  3. SEND, channel by channel. For the deliveries due on a channel it asks
 *     that channel's shared circuit breaker how many sends may start, takes
 *     that many tokens from that channel's shared rate limiter, and claims
 *     exactly that many rows - fairly across groups - so nothing is ever
 *     claimed and then left waiting. Each claimed message is sent with a
 *     timeout:
 *
 *       accepted      -> sent; delivery is confirmed later by receipt or lookup
 *       temporary     -> retry with backoff, or failed once attempts run out
 *       rate_limited  -> the channel backs off; the try is not held against the message
 *       permanent     -> failed at once; a bad address is suppressed
 *       unknown       -> verifying. NOT retried: we might send it twice.
 *
 *     The channels take turns going first, so a channel with a long queue
 *     cannot use up every free slot before the others are looked at.
 *
 *  4. MAINTAIN. Every so often, one instance purges old finished rows.
 *
 * The loop sleeps until something could have changed: a new notification
 * (`nudge`), work finishing, or the earliest of the poll interval, a limiter's
 * next token and a breaker's cooldown.
 */
export class DeliveryWorker {
  readonly id: string;
  private readonly deps: WorkerDeps;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private wake: (() => void) | null = null;
  /** A nudge that arrived while the loop was busy; makes the next sleep return at once. */
  private nudged = false;
  /** Set by a pass that was held back by a limiter or a breaker: when to look again. */
  private retryInMs: number | null = null;
  /** Which channel gets first call on the free slots in the next pass. */
  private firstChannel = 0;
  private maintenanceCheckedAt = 0;
  private housekeeping: Promise<void> | null = null;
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
    await this.housekeeping;
  }

  get active(): number {
    return this.inFlight.size;
  }

  /**
   * One pass: release digests, escalate, verify, send. Returns how many things were picked up.
   * The loop calls this; tests call it directly, then `idle()`.
   */
  async tick(): Promise<number> {
    const { config, store } = this.deps;
    this.retryInMs = null;

    const escalated = (await this.releaseDigests()) + (await this.escalate());

    let free = config.concurrency - this.inFlight.size;
    if (free <= 0) return escalated;

    const verifications = await store.claimForVerification(this.id, free, config.leaseMs);
    for (const delivery of verifications) this.track(delivery.id, this.verify(delivery));
    free -= verifications.length;

    let claimed = 0;
    if (free > 0) {
      const due = await store.dueCounts(free);
      // Rotate who goes first, so no channel is always last in line for the slots.
      const order = CHANNELS.map((_channel, index) => CHANNELS[(this.firstChannel + index) % CHANNELS.length]!);
      this.firstChannel = (this.firstChannel + 1) % CHANNELS.length;

      for (const channel of order) {
        if (free <= 0) break;
        const started = await this.startSends(channel, Math.min(due[channel], free));
        free -= started;
        claimed += started;
      }
    }

    return escalated + verifications.length + claimed;
  }

  /** Resolves when nothing is in flight. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
    await this.housekeeping;
  }

  /**
   * Runs the purge if it is due and no other instance has taken it.
   * Returns whether this instance ran it. The loop calls this now and then.
   */
  async maintain(): Promise<boolean> {
    const { maintenance, store, log } = this.deps;
    if (!(await store.claimMaintenance(PURGE_TASK, maintenance.intervalMs))) return false;

    const startedAt = performance.now();
    const result = await store.purge(maintenance.retentionMs);
    await store.recordMaintenance(PURGE_TASK, { ...result, by: this.id, ms: Math.round(performance.now() - startedAt) });
    if (result.notifications + result.webhook_events > 0) {
      log.info(result, `purged ${result.notifications} finished notification(s) and ${result.webhook_events} old webhook event(s)`);
    }
    return true;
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
      this.maintainIfDue();
      // Held back by a limiter or breaker: they said exactly when it is worth looking again.
      await this.sleepUntilWoken(this.retryInMs === null ? config.pollMs : Math.min(Math.max(this.retryInMs, 20), config.pollMs));
    }
  }

  /** Kicks off housekeeping in the background, at most every MAINTENANCE_CHECK_MS and never twice at once. */
  private maintainIfDue(): void {
    const now = performance.now();
    if (this.housekeeping || now - this.maintenanceCheckedAt < Math.min(MAINTENANCE_CHECK_MS, this.deps.maintenance.intervalMs)) return;

    this.maintenanceCheckedAt = now;
    this.housekeeping = this.maintain()
      .then(() => {})
      .catch((error: unknown) => this.deps.log.error({ err: error }, `housekeeping failed: ${(error as Error).message}`))
      .finally(() => {
        this.housekeeping = null;
      });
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

  private holdBack(ms: number): void {
    this.retryInMs = this.retryInMs === null ? ms : Math.min(this.retryInMs, ms);
  }

  // --- Releasing digests -----------------------------------------------------------

  private async releaseDigests(): Promise<number> {
    const { config, store, log } = this.deps;
    const buckets = await store.releaseDigests(DIGEST_BATCH, config.digestMaxItems);
    for (const { key, size, digestId } of buckets) {
      if (digestId) log.info({ key, size, digestId }, `digest ${digestId}: ${size} notifications for "${key}" go out as one`);
      else log.debug({ key }, `nothing else arrived for "${key}": released on its own`);
    }
    // A digest to an address that is suppressed everywhere is concluded on the spot, which writes events.
    if (buckets.length > 0) this.deps.onEvent?.();
    return buckets.length;
  }

  // --- Escalating ------------------------------------------------------------------

  private async escalate(): Promise<number> {
    const escalated = await this.deps.store.escalateDue(ESCALATION_BATCH);
    for (const { id, from, to } of escalated) {
      this.deps.log.info({ id, from, to }, `notification ${id}: ${from} has not delivered in time, ${to && to !== from ? `also trying ${to}` : "no further channel to try"}`);
    }
    // Starting a channel can conclude a notification (nothing left to try), which writes an event.
    if (escalated.length > 0) this.deps.onEvent?.();
    return escalated.length;
  }

  // --- Sending ---------------------------------------------------------------------

  /** Starts up to `wanted` sends on one channel, within what its breaker and limiter allow. Returns how many started. */
  private async startSends(channel: Channel, wanted: number): Promise<number> {
    if (wanted <= 0) return 0;
    const { config, store } = this.deps;
    const breaker = this.deps.breakers[channel];
    const limiter = this.deps.limiters[channel];

    const permit = await breaker.permits(wanted, this.id);
    if (permit.permits === 0) {
      this.holdBack(permit.retryInMs);
      return 0;
    }

    let batch: Delivery[] = [];
    try {
      const grant = await limiter.acquire(permit.permits);
      if (grant.granted < permit.permits) this.holdBack(grant.retryInMs);

      batch = await store.claim(this.id, channel, grant.granted, config.leaseMs);
      // Another instance may have claimed the rows we were counting on.
      if (batch.length < grant.granted) await limiter.refund(grant.granted - batch.length);
    } finally {
      // We hold the breaker's only trial. If nothing is going out after all - no tokens,
      // no rows, or one of the calls above threw - give it back, or nobody sends until it times out.
      if (permit.trial && batch.length === 0) await breaker.abandonTrial(this.id).catch(() => {});
    }

    for (const delivery of batch) this.track(delivery.id, this.deliver(delivery));
    return batch.length;
  }

  private async deliver(delivery: Delivery): Promise<void> {
    const { config, store, provider, log } = this.deps;
    const { id, channel, attempts } = delivery;
    const breaker = this.deps.breakers[channel];
    const what = describe(delivery);
    const fields = { id, notificationId: delivery.notification_id, channel, to: delivery.address, attempt: attempts };

    // The address may have been suppressed after this delivery was queued - by a
    // bounce on another notification to the same person, say.
    if (await store.suppressIfListed(id, this.id)) {
      await this.deps.limiters[channel].refund(1);
      await breaker.abandonTrial(this.id);
      this.deps.onEvent?.();
      log.info(fields, `${what}: address was suppressed in the meantime - not sent`);
      return;
    }

    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);

    let messageId: string;
    try {
      const message = { channel, to: delivery.address!, subject: delivery.subject, body: delivery.body, reference: id };
      messageId = (await provider.send(message, AbortSignal.timeout(config.providerTimeoutMs))).id;
    } catch (error) {
      return this.sendFailed(delivery, error, elapsed());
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

  private async sendFailed(delivery: Delivery, error: unknown, elapsedMs: number): Promise<void> {
    const { config, store, log } = this.deps;
    const { id, channel, attempts } = delivery;
    const breaker = this.deps.breakers[channel];
    const limiter = this.deps.limiters[channel];
    const what = describe(delivery);
    const fields = { id, notificationId: delivery.notification_id, channel, to: delivery.address, attempt: attempts, ms: elapsedMs };
    const failure = error instanceof ProviderError ? error : new ProviderError("unknown", (error as Error).message);

    switch (failure.kind) {
      case "rate_limited": {
        // Not this message's fault, and not a sign the provider is unhealthy: slow the channel down instead.
        const waitMs = failure.retryAfterMs ?? 1000;
        await limiter.penalize(waitMs);
        // If this was the breaker's trial send, it proved nothing either way: hand the trial back.
        await breaker.abandonTrial(this.id);
        await store.retryLater(id, this.id, failure.message, waitMs, { refundAttempt: true });
        log.warn({ ...fields, retryInMs: waitMs }, `${what}: ${failure.message} - all ${channel} sending paused for ${waitMs}ms`);
        return;
      }

      case "permanent":
        // The provider is evidently up; it just will not take this one.
        await breaker.success(this.id);
        await store.markFailed(id, this.id, failure.message, { suppress: failure.badAddress });
        this.deps.onEvent?.();
        log.error({ ...fields, reason: failure.message }, `gave up on ${what}: ${failure.message}${failure.badAddress ? " - address suppressed" : ""}`);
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

  // --- Verifying -------------------------------------------------------------------

  private async verify(delivery: Verification): Promise<void> {
    try {
      if (delivery.status === "sent") await this.checkOverdueReceipt(delivery);
      else await this.resolveUnknownSend(delivery);
    } catch (error) {
      // The lookup itself failed. Reads are harmless to repeat; come back shortly.
      const delayMs = Math.max(backoffDelay(3, this.deps.config.backoffBaseMs, this.deps.config.backoffCapMs, this.deps.random), 250);
      await this.deps.store.verifyLater(delivery.id, this.id, delayMs);
      this.deps.log.warn({ id: delivery.id, retryInMs: delayMs }, `could not ask the provider about ${delivery.id}: ${(error as Error).message}`);
    }
  }

  /** Was a send of unknown outcome accepted or not? */
  private async resolveUnknownSend(delivery: Verification): Promise<void> {
    const { config, store, provider, log } = this.deps;
    const { id, channel, attempts } = delivery;
    const what = describe(delivery);
    const fields = { id, notificationId: delivery.notification_id, channel, to: delivery.address, attempt: attempts };

    const [found, ...extras] = await provider.search(id);

    if (found) {
      if (extras.length > 0) log.error({ ...fields, copies: extras.length + 1 }, `${what} exists ${extras.length + 1} times at the provider`);

      if (found.status === "accepted") {
        if (await store.markSent(id, this.id, found.id, config.receiptTimeoutMs)) this.deps.onEvent?.();
        log.info({ ...fields, providerMessageId: found.id }, `${what}: the provider did accept it (attempt ${attempts})`);
      } else {
        await this.settle(delivery, found);
      }
      return;
    }

    // Not found - but the search lags. Only once the provider's promised delay has passed does "not found" mean "not sent".
    const remainingMs = config.lookupSlaMs - delivery.attempt_age_ms;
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
  private async checkOverdueReceipt(delivery: Verification): Promise<void> {
    const { config, store, provider, log } = this.deps;
    const { id } = delivery;
    const what = describe(delivery);

    const message = await provider.get(delivery.provider_message_id!);

    if (message && message.status !== "accepted") {
      await this.settle(delivery, message);
      return;
    }

    const waited = delivery.sent_age_ms ?? 0;
    if (!message || waited >= config.receiptGiveUpMs) {
      // Accepted by the provider, final outcome unknown. Close it so the notification can move on;
      // a receipt that turns up later is still honoured.
      const note = message ? "delivery never confirmed" : "provider no longer knows this message";
      if (await store.stopWaiting(id, this.id, note)) this.deps.onEvent?.();
      log.warn({ id, notificationId: delivery.notification_id }, `${what}: stopped waiting for a delivery confirmation (${note})`);
      return;
    }
    // Still in transit. Ask less and less often.
    await store.verifyLater(id, this.id, Math.min(Math.max(waited, config.receiptTimeoutMs, 250), Math.max(config.backoffCapMs, 250)));
  }

  /** Records what a lookup found: the message was delivered, or it bounced. */
  private async settle(delivery: Verification, message: ProviderMessage): Promise<void> {
    const { store, log } = this.deps;
    const status = message.status === "bounced" ? "bounced" : "delivered";
    const providerMessageId = message.id;
    const result = await store.applyOutcome({
      status,
      providerMessageId,
      reference: delivery.id,
      occurredAt: message.settledAt ? new Date(message.settledAt) : undefined,
      reason: message.bounceReason,
      hard: message.hardBounce,
    });
    if (result === "applied") {
      this.deps.onEvent?.();
      log.info({ id: delivery.id, notificationId: delivery.notification_id, providerMessageId }, `${describe(delivery)}: ${status} (we asked)`);
    }
  }
}

/** A delivery in a log line: `push to device-token-abc123`. */
function describe(delivery: Delivery): string {
  return `${delivery.channel} to ${delivery.address}`;
}
