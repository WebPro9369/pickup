import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export interface Email {
  to: string;
  subject: string;
  body: string;
}

export interface SentEmail extends Email {
  providerMessageId: string;
  sentAt: string;
}

/** How the fake provider misbehaves. Rates are probabilities between 0 and 1. */
export interface Chaos {
  /** The send fails cleanly: nothing is delivered and the provider says so. */
  failureRate: number;
  /**
   * The e-mail IS delivered, but the provider never answers, so the caller
   * only sees a timeout. The classic "did it go through or not?" failure.
   */
  ghostRate: number;
  minLatencyMs: number;
  maxLatencyMs: number;
}

export class ProviderError extends Error {}

export interface EmailProvider {
  send(email: Email, signal?: AbortSignal): Promise<SentEmail>;
}

const OUTBOX_LIMIT = 500;

/**
 * Stands in for a third-party e-mail API (think SES, Postmark, SendGrid).
 * "Delivered" e-mails land in an in-memory outbox instead of a real inbox.
 */
export class FakeEmailProvider implements EmailProvider {
  chaos: Chaos;
  /** Source of the dice rolls. Tests replace it to script the outcomes. */
  random: () => number;
  private readonly delivered: SentEmail[] = [];

  constructor(chaos: Chaos, random: () => number = Math.random) {
    this.chaos = chaos;
    this.random = random;
  }

  async send(email: Email, signal?: AbortSignal): Promise<SentEmail> {
    const { failureRate, ghostRate, minLatencyMs, maxLatencyMs } = this.chaos;
    const roll = this.random();

    await sleep(minLatencyMs + this.random() * Math.max(maxLatencyMs - minLatencyMs, 0), undefined, { signal });

    if (roll < failureRate) throw new ProviderError("Provider answered 503");

    const sent: SentEmail = { ...email, providerMessageId: `msg_${randomUUID()}`, sentAt: new Date().toISOString() };
    this.delivered.push(sent);
    if (this.delivered.length > OUTBOX_LIMIT) this.delivered.shift();

    if (roll < failureRate + ghostRate) {
      // Delivered, but the answer never arrives: hang until the caller gives up.
      await sleep(2 ** 31 - 1, undefined, { signal, ref: false });
    }

    return sent;
  }

  /** Everything that was actually delivered, oldest first. */
  outbox(): readonly SentEmail[] {
    return this.delivered;
  }

  clearOutbox(): void {
    this.delivered.length = 0;
  }
}
