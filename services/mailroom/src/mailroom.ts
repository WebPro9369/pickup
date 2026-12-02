import { randomUUID } from "node:crypto";

export type MessageStatus = "accepted" | "delivered" | "bounced";

/** The kinds of message this vendor carries. Each has its own address format and its own rate limit. */
export const CHANNELS = ["email", "push", "sms"] as const;
export type Channel = (typeof CHANNELS)[number];

export interface RateLimit {
  perSecond: number;
  burst: number;
}

export interface Message {
  id: string;
  channel: Channel;
  /** An e-mail address, a device token or a phone number, depending on the channel. */
  to: string;
  /** E-mail subject or push title. Empty for SMS. */
  subject: string;
  body: string;
  /** Opaque value from the caller. Messages can be searched by it. */
  reference: string | null;
  status: MessageStatus;
  bounceReason: string | null;
  /**
   * "hard": the address itself is no good, and never will be - stop sending to it.
   * "soft": this message could not be delivered (mailbox full, phone off); the next one may be.
   */
  bounceType: "hard" | "soft" | null;
  acceptedAt: number;
  settledAt: number | null;
  /** Searching by reference only finds the message from this moment on (search is eventually consistent). */
  searchableAt: number;
}

export interface NewMessage {
  channel?: Channel;
  to: string;
  subject?: string;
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
  /** An accepted message later bounces (softly) instead of being delivered. */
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
  message: { id: string; reference: string | null; status: MessageStatus; bounce_reason: string | null; bounce_type: "hard" | "soft" | null };
}

// What a well-formed address looks like on each channel. Anything else is rejected for good.
const ADDRESS: Record<Channel, RegExp> = {
  email: /^[^@\s]+@[^@\s]+$/,
  push: /^[A-Za-z0-9:_-]{8,200}$/,
  sms: /^\+[0-9]{7,15}$/,
};

// Addresses that behave the same way every time, for demos and tests:
//   e-mail  anything@invalid.test / anything@bounce.test
//   push    tokens starting invalid- / bounce-
//   sms     numbers ending 9999 / 0000
const ALWAYS_REJECTED = /@invalid\.test$|^invalid-|^\+[0-9]*9999$/i;
const ALWAYS_BOUNCES = /@bounce\.test$|^bounce-|^\+[0-9]*0000$/i;

const HARD_BOUNCE: Record<Channel, string> = {
  email: "mailbox does not exist",
  push: "device token is no longer registered",
  sms: "number is not in service",
};
const SOFT_BOUNCE: Record<Channel, string> = {
  email: "mailbox is full",
  push: "device was unreachable",
  sms: "handset was unreachable",
};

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
  private readonly buckets: Record<Channel, { tokens: number; refilledAt: number }>;
  readonly rateLimits: Record<Channel, RateLimit>;
  readonly counters = { accepted: 0, rate_limited: 0, refused: 0, rejected: 0, ghosted: 0, delivered: 0, bounced: 0 };
  /** The same story per channel, for the two numbers that differ most between them. */
  readonly byChannel: Record<Channel, { accepted: number; rate_limited: number }>;

  constructor(chaos: Chaos, rateLimits: Record<Channel, RateLimit>, random: () => number = Math.random) {
    this.chaos = chaos;
    this.rateLimits = rateLimits;
    this.random = random;
    const now = Date.now();
    this.buckets = Object.fromEntries(CHANNELS.map((channel) => [channel, { tokens: rateLimits[channel].burst, refilledAt: now }])) as Mailroom["buckets"];
    this.byChannel = Object.fromEntries(CHANNELS.map((channel) => [channel, { accepted: 0, rate_limited: 0 }])) as Mailroom["byChannel"];
  }

  /** Takes one send from the channel's allowance. Returns 0 when allowed, otherwise the milliseconds to wait. */
  throttle(channel: Channel): number {
    const now = Date.now();
    const { perSecond, burst } = this.rateLimits[channel];
    const bucket = this.buckets[channel];
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.refilledAt) / 1000) * perSecond);
    bucket.refilledAt = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    this.counters.rate_limited += 1;
    this.byChannel[channel].rate_limited += 1;
    return Math.ceil(((1 - bucket.tokens) / perSecond) * 1000);
  }

  /** Whether this address can never receive anything on this channel: malformed, or one of the always-rejected ones. */
  isUndeliverable(channel: Channel, address: string): boolean {
    return !ADDRESS[channel].test(address) || ALWAYS_REJECTED.test(address);
  }

  /** Accepts a message and schedules its fate. */
  accept(input: NewMessage): Message {
    const { minDeliveryMs, maxDeliveryMs, maxLookupLagMs, bounceRate } = this.chaos;
    const now = Date.now();
    const channel = input.channel ?? "email";
    const message: Message = {
      id: `msg_${randomUUID()}`,
      channel,
      to: input.to,
      subject: input.subject ?? "",
      body: input.body,
      reference: input.reference ?? null,
      status: "accepted",
      bounceReason: null,
      bounceType: null,
      acceptedAt: now,
      settledAt: null,
      searchableAt: now + this.random() * maxLookupLagMs,
    };
    this.messages.set(message.id, message);
    this.counters.accepted += 1;
    this.byChannel[channel].accepted += 1;
    if (this.messages.size > MAX_MESSAGES) this.messages.delete(this.messages.keys().next().value!);

    // The always-bouncing addresses bounce hard. Bounces at random are soft: bad luck, not a bad address.
    const bounces = ALWAYS_BOUNCES.test(input.to) ? "hard" : this.random() < bounceRate ? "soft" : null;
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

  /** What actually reached people, newest first; optionally one channel only. */
  inbox(channel?: Channel): Message[] {
    return [...this.messages.values()]
      .filter((message) => message.status === "delivered" && (!channel || message.channel === channel))
      .reverse();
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

  private settle(message: Message, bounces: "hard" | "soft" | null): void {
    if (!this.messages.has(message.id)) return;

    message.status = bounces ? "bounced" : "delivered";
    message.bounceType = bounces;
    message.bounceReason = bounces === "hard" ? HARD_BOUNCE[message.channel] : bounces === "soft" ? SOFT_BOUNCE[message.channel] : null;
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
    message: { id: message.id, reference: message.reference, status: message.status, bounce_reason: message.bounceReason, bounce_type: message.bounceType },
  };
}

/** What the API shows of a message. */
export function present(message: Message) {
  return {
    id: message.id,
    channel: message.channel,
    to: message.to,
    subject: message.subject,
    reference: message.reference,
    status: message.status,
    bounce_reason: message.bounceReason,
    bounce_type: message.bounceType,
    accepted_at: new Date(message.acceptedAt).toISOString(),
    settled_at: message.settledAt ? new Date(message.settledAt).toISOString() : null,
  };
}
