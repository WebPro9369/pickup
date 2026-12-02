import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { backoffDelay } from "./backoff.ts";
import { CHANNELS, type Channel } from "./channels.ts";
import type { SharedCircuitBreaker } from "./circuitBreaker.ts";
import type { AdaptiveConfig, MaintenanceConfig, WorkerConfig } from "./config.ts";
import { ProviderError, type FailureKind, type Provider, type ProviderMessage } from "./provider.ts";
import type { RateDecision, SharedRateLimiter } from "./rateLimiter.ts";
import type { Delivery, NotificationStore, Verification } from "./store.ts";

export interface WorkerDeps {
  config: WorkerConfig;
  adaptive: AdaptiveConfig;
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

// --- Measuring ---------------------------------------------------------------------

/** How a send ended, as far as tuning is concerned. */
export type SendOutcome = "accepted" | FailureKind;

/** What a channel has looked like from this instance over the last little while. */
export interface WindowStats {
  /** Sends that ended within the window. */
  sends: number;
  accepted: number;
  /** Sends the provider turned away with "too many requests". */
  rateLimited: number;
  /** Sends that failed temporarily or got no answer - the kinds that say the provider is unwell. */
  troubled: number;
  /** troubled / sends, or 0 when there were none. */
  errorRatio: number;
  /** Median and 95th-percentile time the provider took to answer (or to time out), in ms. 0 with no sends. */
  p50Ms: number;
  p95Ms: number;
  /** Passes in which the shared rate limit granted fewer tokens than this channel had work for. */
  starved: number;
  /** Passes in which this instance's own in-flight limit for the channel was what held it back. */
  laneFull: number;
}

interface Sample {
  at: number;
  ms: number;
  outcome: SendOutcome;
}

const MAX_SAMPLES = 2000;

/**
 * A sliding window over one channel's recent sends, as seen by this instance.
 * It is the only input the tuning below has: nothing here talks to the
 * database or the provider, and nothing is shared between instances.
 */
export class SendWindow {
  private samples: Sample[] = [];
  private starvedAt: number[] = [];
  private laneFullAt: number[] = [];
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(windowMs: number, now: () => number = () => performance.now()) {
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Records how one send ended and how long the provider took over it. */
  record(outcome: SendOutcome, ms: number): void {
    this.samples.push({ at: this.now(), ms, outcome });
    if (this.samples.length > MAX_SAMPLES) this.samples.splice(0, this.samples.length - MAX_SAMPLES);
  }

  /** Notes that the rate limit left work waiting: there was demand for a higher rate. */
  noteStarved(): void {
    this.starvedAt.push(this.now());
  }

  /** Notes that this instance's own in-flight limit left work waiting. */
  noteLaneFull(): void {
    this.laneFullAt.push(this.now());
  }

  /**
   * Forgets what has been seen. Called after the rate has been cut on the
   * strength of it: the same bad minute must not be punished twice.
   */
  clear(): void {
    this.samples = [];
    this.starvedAt = [];
    this.laneFullAt = [];
  }

  stats(): WindowStats {
    const since = this.now() - this.windowMs;
    this.samples = this.samples.filter((sample) => sample.at >= since);
    this.starvedAt = this.starvedAt.filter((at) => at >= since);
    this.laneFullAt = this.laneFullAt.filter((at) => at >= since);

    const count = (...outcomes: SendOutcome[]) => this.samples.filter((sample) => outcomes.includes(sample.outcome)).length;
    const sends = this.samples.length;
    const troubled = count("temporary", "unknown");
    const times = this.samples.map((sample) => sample.ms).sort((a, b) => a - b);

    return {
      sends,
      accepted: count("accepted"),
      rateLimited: count("rate_limited"),
      troubled,
      errorRatio: sends === 0 ? 0 : troubled / sends,
      p50Ms: percentile(times, 0.5),
      p95Ms: percentile(times, 0.95),
      starved: this.starvedAt.length,
      laneFull: this.laneFullAt.length,
    };
  }
}

/** The value below which `fraction` of the sorted values fall (nearest rank). 0 for an empty list. */
export function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(fraction * sorted.length);
  return Math.round(sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!);
}

// --- Tuning ------------------------------------------------------------------------

const round = (rate: number) => Math.round(rate * 100) / 100;

/**
 * What the shared sending rate for a channel should become, given how its
 * recent sends went. Returns null to leave it alone.
 *
 * This is additive increase, multiplicative decrease - the scheme TCP uses for
 * the same problem: back off sharply and at once when told to, creep back up
 * while all is well, and the rate hovers just under what the other side takes.
 *
 *   rate limited (even once)          -> x backoffFactor
 *   struggling (failures, or slow)    -> x easeFactor
 *   healthy AND the rate was limiting -> + recoveryFraction of the ceiling
 *   otherwise                         -> no change
 *
 * It never goes above the ceiling (the configured rate) or below
 * minRateFraction of it. Raising needs evidence of demand (`starved`): a rate
 * nobody is running into is not worth probing upwards.
 */
export function decideRate(current: number, ceiling: number, stats: WindowStats, config: AdaptiveConfig): RateDecision | null {
  if (!config.enabled) return null;
  const floor = ceiling * config.minRateFraction;
  const changed = (rate: number, reason: string): RateDecision | null => {
    const next = round(Math.min(Math.max(rate, floor), ceiling));
    return Math.abs(next - current) < 0.01 ? null : { rate: next, reason };
  };

  if (stats.rateLimited > 0) {
    return changed(current * config.backoffFactor, `the provider rate limited us ${stats.rateLimited} time(s)`);
  }
  if (stats.sends < config.minSamples) return null;

  const failing = stats.errorRatio >= config.errorThreshold;
  const slow = stats.p95Ms > config.targetLatencyMs * 2;
  if (failing || slow) {
    const symptoms = [failing ? `${Math.round(stats.errorRatio * 100)}% of sends failing` : null, slow ? `p95 ${stats.p95Ms}ms` : null].filter(Boolean).join(", ");
    return changed(current * config.easeFactor, `the provider is struggling (${symptoms})`);
  }

  const healthy = stats.errorRatio < config.errorThreshold / 2 && stats.p95Ms <= config.targetLatencyMs;
  if (healthy && stats.starved > 0 && current < ceiling) {
    return changed(current + ceiling * config.recoveryFraction, `healthy (p95 ${stats.p95Ms}ms) with work waiting on the rate limit`);
  }
  return null;
}

/**
 * How many sends this instance should have in flight on a channel at once.
 *
 * The rate limits how often sends START; this limits how many are OUT. They
 * are different things: at five a second, a provider answering in 100ms has
 * one send in flight and one answering in 5s has twenty-five - and piling more
 * onto a provider that slow only makes it slower. So when answers are slow or
 * failing the limit shrinks, and it grows back, one at a time, when answers are
 * quick and the limit was what held work back.
 */
export function decideConcurrency(current: number, max: number, stats: WindowStats, config: AdaptiveConfig): number {
  if (!config.enabled || stats.sends < config.minSamples) return current;

  if (stats.p95Ms > config.targetLatencyMs * 2 || stats.errorRatio >= config.errorThreshold) {
    return Math.max(1, Math.min(current - 1, Math.floor(current * 0.75)));
  }
  if (stats.p95Ms <= config.targetLatencyMs && stats.laneFull > 0) return Math.min(max, current + 1);
  return current;
}

/** One channel as this instance sees it: what it has measured, and the limits it has set itself. */
interface Lane {
  window: SendWindow;
  /** Sends this instance has out on the channel right now. */
  inFlight: number;
  /** The most it allows itself. Starts at the worker's concurrency and is tuned from there. */
  limit: number;
  tunedAt: number;
}

export interface LaneStats extends WindowStats {
  in_flight: number;
  limit: number;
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
 *     Before the sends of a pass, TUNE: from how the sends on each channel have
 *     been going, the shared sending rate is lowered or raised (`decideRate`),
 *     and so is this instance's own limit on sends in flight
 *     (`decideConcurrency`).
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
  private readonly lanes: Record<Channel, Lane>;
  private maintenanceCheckedAt = 0;
  private housekeeping: Promise<void> | null = null;
  private loop: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.deps = deps;
    this.id = deps.id ?? `worker-${randomUUID().slice(0, 8)}`;
    this.lanes = Object.fromEntries(
      CHANNELS.map((channel) => [channel, { window: new SendWindow(deps.adaptive.windowMs), inFlight: 0, limit: deps.config.concurrency, tunedAt: 0 }])
    ) as Record<Channel, Lane>;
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

  /** Per channel: what this instance has measured lately, and the in-flight limit it is working to. For /stats. */
  laneStats(): Record<Channel, LaneStats> {
    return Object.fromEntries(
      CHANNELS.map((channel) => {
        const lane = this.lanes[channel];
        return [channel, { ...lane.window.stats(), in_flight: lane.inFlight, limit: lane.limit }];
      })
    ) as Record<Channel, LaneStats>;
  }

  /**
   * One pass: release digests, escalate, verify, send. Returns how many things were picked up.
   * The loop calls this; tests call it directly, then `idle()`.
   */
  async tick(): Promise<number> {
    const { config, store } = this.deps;
    this.retryInMs = null;

    const escalated = (await this.releaseDigests()) + (await this.escalate());
    // Before anything is sent: this pass should already run at the speed the last one earned.
    await this.tune();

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

  // --- Tuning ----------------------------------------------------------------------

  /**
   * Adjusts each channel's shared rate and this instance's in-flight limit, at
   * most once per `adaptive.intervalMs` per channel. Trouble here must never
   * stop the queue, so failures are logged and forgotten.
   */
  private async tune(): Promise<void> {
    const { adaptive, config, log } = this.deps;
    if (!adaptive.enabled) return;

    const now = performance.now();
    for (const channel of CHANNELS) {
      const lane = this.lanes[channel];
      if (lane.tunedAt !== 0 && now - lane.tunedAt < adaptive.intervalMs) continue;
      lane.tunedAt = now;

      const stats = lane.window.stats();
      if (stats.sends === 0 && stats.rateLimited === 0) continue;

      const limit = decideConcurrency(lane.limit, config.concurrency, stats, adaptive);
      if (limit !== lane.limit) {
        log.info({ channel, limit, previous: lane.limit, p95Ms: stats.p95Ms }, `${channel}: at most ${limit} in flight on this instance now (was ${lane.limit}; p95 ${stats.p95Ms}ms)`);
        lane.limit = limit;
      }

      try {
        const limiter = this.deps.limiters[channel];
        const change = await limiter.adjust(adaptive.intervalMs, this.id, (current) => decideRate(current, limiter.ceiling, stats, adaptive));
        if (!change) continue;

        const direction = change.rate < change.previous ? "lowered" : "raised";
        log.warn({ channel, ...change }, `${channel} rate ${direction} from ${round(change.previous)}/s to ${round(change.rate)}/s for every instance: ${change.reason}`);
        if (change.rate < change.previous) lane.window.clear();
      } catch (error) {
        log.error({ channel, err: error }, `could not tune the ${channel} rate: ${(error as Error).message}`);
      }
    }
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
    const lane = this.lanes[channel];

    // This instance's own ceiling on sends in flight for the channel.
    const room = lane.limit - lane.inFlight;
    if (room < wanted) lane.window.noteLaneFull();
    wanted = Math.min(wanted, room);
    if (wanted <= 0) return 0;

    const permit = await breaker.permits(wanted, this.id);
    if (permit.permits === 0) {
      this.holdBack(permit.retryInMs);
      return 0;
    }

    let batch: Delivery[] = [];
    try {
      const grant = await limiter.acquire(permit.permits);
      if (grant.granted < permit.permits) {
        this.holdBack(grant.retryInMs);
        lane.window.noteStarved();
      }

      batch = await store.claim(this.id, channel, grant.granted, config.leaseMs);
      // Another instance may have claimed the rows we were counting on.
      if (batch.length < grant.granted) await limiter.refund(grant.granted - batch.length);
    } finally {
      // We hold the breaker's only trial. If nothing is going out after all - no tokens,
      // no rows, or one of the calls above threw - give it back, or nobody sends until it times out.
      if (permit.trial && batch.length === 0) await breaker.abandonTrial(this.id).catch(() => {});
    }

    for (const delivery of batch) {
      lane.inFlight += 1;
      this.track(delivery.id, this.deliver(delivery).finally(() => (lane.inFlight -= 1)));
    }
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

    this.lanes[channel].window.record("accepted", elapsed());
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
    this.lanes[channel].window.record(failure.kind, elapsedMs);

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
