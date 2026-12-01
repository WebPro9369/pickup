import { randomUUID } from "node:crypto";

export type MessageStatus = "accepted" | "delivered" | "bounced";

export interface Message {
  id: string;
  to: string;
  subject: string;
  body: string;
  /** Opaque value from the caller. Messages can be searched by it. */
  reference: string | null;
  status: MessageStatus;
  bounceReason: string | null;
  acceptedAt: number;
  settledAt: number | null;
  /** Searching by reference only finds the message from this moment on (search is eventually consistent). */
  searchableAt: number;
}

export interface NewMessage {
  to: string;
  subject: string;
  body: string;
  reference?: string | null;
}

/** How the service misbehaves. Rates are probabilities between 0 and 1. */
export interface Chaos {
  /** A send is refused with 503. Nothing is accepted. */
  failureRate: number;
  /** A send IS accepted, but the response never arrives, so the caller only sees a timeout. */
  ghostRate: number;
  /** A send is refused for good with 422, as if the address were malformed. */
  rejectRate: number;
  /** An accepted message later bounces instead of being delivered. */
  bounceRate: number;
  /** How long a send takes to be processed. */
  minLatencyMs: number;
  maxLatencyMs: number;
  /** How long after acceptance a message is delivered or bounces. */
  minDeliveryMs: number;
  maxDeliveryMs: number;
  /** Search by reference lags behind acceptance by up to this long. */
  maxLookupLagMs: number;
  /** A receipt is sent twice. */
  duplicateReceiptRate: number;
  /** A receipt is never sent; the caller has to ask. */
  dropReceiptRate: number;
}

export interface Receipt {
  id: string;
  type: "message.delivered" | "message.bounced";
  occurred_at: string;
  message: { id: string; reference: string | null; status: MessageStatus; bounce_reason: string | null };
}

// Addresses that behave the same way every time, for demos and tests.
const ALWAYS_REJECTED = /@invalid\.test$/i;
const ALWAYS_BOUNCES = /@bounce\.test$/i;

const MAX_MESSAGES = 5000;

/**
 * The service's state and rules, without HTTP: which messages exist, when they
 * settle, and what a search can see. Everything lives in memory - this stands
 * in for somebody else's system, and a restart is a new day.
 */
export class Mailroom {
  chaos: Chaos;
  /** Source of the dice rolls. Tests replace it to script outcomes. */
  random: () => number;
  /** Called when a message is delivered or bounces. */
  onSettled: (message: Message) => void = () => {};
  private readonly messages = new Map<string, Message>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private tokens: number;
  private refilledAt = Date.now();
  private readonly rateLimit: { perSecond: number; burst: number };
  readonly counters = { accepted: 0, rate_limited: 0, refused: 0, rejected: 0, ghosted: 0, delivered: 0, bounced: 0 };

  constructor(chaos: Chaos, rateLimit: { perSecond: number; burst: number }, random: () => number = Math.random) {
    this.chaos = chaos;
    this.rateLimit = rateLimit;
    this.random = random;
    this.tokens = rateLimit.burst;
  }

  /** Takes one send from the allowance. Returns 0 when allowed, otherwise the milliseconds to wait. */
  throttle(): number {
    const now = Date.now();
    const { perSecond, burst } = this.rateLimit;
    this.tokens = Math.min(burst, this.tokens + ((now - this.refilledAt) / 1000) * perSecond);
    this.refilledAt = now;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    this.counters.rate_limited += 1;
    return Math.ceil(((1 - this.tokens) / perSecond) * 1000);
  }

  isAlwaysRejected(address: string): boolean {
    return ALWAYS_REJECTED.test(address);
  }

  /** Accepts a message and schedules its fate. */
  accept(input: NewMessage): Message {
    const { minDeliveryMs, maxDeliveryMs, maxLookupLagMs, bounceRate } = this.chaos;
    const now = Date.now();
    const message: Message = {
      id: `msg_${randomUUID()}`,
      to: input.to,
      subject: input.subject,
      body: input.body,
      reference: input.reference ?? null,
      status: "accepted",
      bounceReason: null,
      acceptedAt: now,
      settledAt: null,
      searchableAt: now + this.random() * maxLookupLagMs,
    };
    this.messages.set(message.id, message);
    this.counters.accepted += 1;
    if (this.messages.size > MAX_MESSAGES) this.messages.delete(this.messages.keys().next().value!);

    const bounces = ALWAYS_BOUNCES.test(input.to) || this.random() < bounceRate;
    const delay = minDeliveryMs + this.random() * Math.max(maxDeliveryMs - minDeliveryMs, 0);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.settle(message, bounces);
    }, delay);
    timer.unref();
    this.timers.add(timer);

    return message;
  }

  get(id: string): Message | null {
    return this.messages.get(id) ?? null;
  }

  /** Messages carrying `reference` that the search index has caught up with, oldest first. */
  search(reference: string): Message[] {
    const now = Date.now();
    return [...this.messages.values()].filter((message) => message.reference === reference && message.searchableAt <= now);
  }

  /** What actually reached people, newest first. */
  inbox(): Message[] {
    return [...this.messages.values()].filter((message) => message.status === "delivered").reverse();
  }

  clear(): number {
    const count = this.messages.size;
    this.messages.clear();
    return count;
  }

  /** Cancels pending deliveries. Call on shutdown. */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private settle(message: Message, bounces: boolean): void {
    if (!this.messages.has(message.id)) return;

    message.status = bounces ? "bounced" : "delivered";
    message.bounceReason = bounces ? "mailbox does not exist" : null;
    message.settledAt = Date.now();
    this.counters[message.status] += 1;
    this.onSettled(message);
  }
}

export function toReceipt(message: Message): Receipt {
  return {
    id: `rcpt_${randomUUID()}`,
    type: message.status === "bounced" ? "message.bounced" : "message.delivered",
    occurred_at: new Date(message.settledAt ?? Date.now()).toISOString(),
    message: { id: message.id, reference: message.reference, status: message.status, bounce_reason: message.bounceReason },
  };
}

/** What the API shows of a message. */
export function present(message: Message) {
  return {
    id: message.id,
    to: message.to,
    subject: message.subject,
    reference: message.reference,
    status: message.status,
    bounce_reason: message.bounceReason,
    accepted_at: new Date(message.acceptedAt).toISOString(),
    settled_at: message.settledAt ? new Date(message.settledAt).toISOString() : null,
  };
}
