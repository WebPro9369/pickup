import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { backoffDelay } from "./backoff.ts";
import type { WebhookConfig } from "./config.ts";
import { sign, SIGNATURE_HEADER } from "./signature.ts";
import type { NotificationStore, WebhookEvent } from "./store.ts";

export interface DispatcherDeps {
  config: WebhookConfig;
  store: NotificationStore;
  log: FastifyBaseLogger;
  fetch?: typeof fetch;
  random?: () => number;
}

const BATCH = 20;

/**
 * Delivers the webhook outbox to Rails.
 *
 * Guarantees, and their limits:
 *  - At least once. A delivery that succeeded on the receiver's side but whose
 *    answer we never saw is sent again. Every event carries a stable `id`.
 *  - No ordering. Events for different notifications, and retries, interleave.
 *  - Any 2xx counts as delivered. Anything else is retried with backoff and
 *    abandoned after `maxAttempts`; abandoned events stay in the table.
 */
export class WebhookDispatcher {
  private readonly deps: DispatcherDeps;
  private readonly shutdown = new AbortController();
  private wake: (() => void) | null = null;
  private nudged = false;
  private loop: Promise<void> | null = null;

  constructor(deps: DispatcherDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return this.deps.config.url !== "";
  }

  start(): void {
    if (this.enabled) this.loop ??= this.run();
  }

  nudge(): void {
    this.nudged = true;
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    this.nudge();
    await this.loop;
  }

  /** Delivers one batch. Returns how many events it attempted. */
  async tick(): Promise<number> {
    const { config, store } = this.deps;
    // The lease only has to outlast one HTTP attempt.
    const events = await store.claimEvents(BATCH, config.timeoutMs * 2 + 1000);
    await Promise.all(events.map((event) => this.dispatch(event)));
    return events.length;
  }

  private async run(): Promise<void> {
    const { config, log } = this.deps;

    while (!this.shutdown.signal.aborted) {
      let attempted = 0;
      try {
        attempted = await this.tick();
      } catch (error) {
        log.error({ err: error }, `webhook dispatch failed: ${(error as Error).message}`);
      }
      // A full batch means there is probably more waiting.
      if (attempted === BATCH) continue;
      if (this.nudged) {
        this.nudged = false;
        continue;
      }

      const timer = new AbortController();
      const woken = new Promise<void>((resolve) => (this.wake = resolve));
      await Promise.race([woken, sleep(config.pollMs, undefined, { signal: timer.signal }).catch(() => {})]);
      this.wake = null;
      this.nudged = false;
      timer.abort();
    }
  }

  private async dispatch(event: WebhookEvent): Promise<void> {
    const { config, store, log } = this.deps;
    const send = this.deps.fetch ?? fetch;
    const body = JSON.stringify({ id: event.id, ...event.payload });
    const fields = { eventId: event.id, type: event.type, notificationId: event.notification_id, attempt: event.attempts };

    let problem: string;
    try {
      const response = await send(config.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: sign(body, config.secret) },
        body,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (response.ok) {
        await store.markEventDelivered(event.id);
        log.info(fields, `webhook ${event.type} delivered (attempt ${event.attempts})`);
        return;
      }
      problem = `receiver answered ${response.status}`;
    } catch (error) {
      problem = (error as Error).name === "TimeoutError" ? "receiver timed out" : `receiver unreachable: ${(error as Error).message}`;
    }

    if (event.attempts >= config.maxAttempts) {
      await store.abandonEvent(event.id, problem);
      log.error({ ...fields, problem }, `webhook ${event.type} abandoned after ${event.attempts} attempts: ${problem}`);
      return;
    }

    const delayMs = backoffDelay(event.attempts, config.backoffBaseMs, config.backoffCapMs, this.deps.random);
    await store.retryEventLater(event.id, problem, delayMs);
    log.warn({ ...fields, problem, retryInMs: delayMs }, `webhook ${event.type} not delivered: ${problem} - retrying in ${delayMs}ms`);
  }
}
