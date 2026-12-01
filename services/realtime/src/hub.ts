/** Anything that can receive a text frame. A WebSocket in production, a fake in tests. */
export interface Subscriber {
  send(frame: string): void;
}

export interface OutgoingMessage {
  type: "message";
  channel: string;
  event: string;
  data: unknown;
  sent_at: string;
}

/**
 * In-memory pub/sub: which subscriber listens to which channel.
 * Delivery is at-most-once to whoever is connected right now; nothing is stored.
 */
export class Hub {
  private readonly channels = new Map<string, Set<Subscriber>>();

  subscribe(subscriber: Subscriber, channel: string): void {
    let subscribers = this.channels.get(channel);
    if (!subscribers) {
      subscribers = new Set();
      this.channels.set(channel, subscribers);
    }
    subscribers.add(subscriber);
  }

  unsubscribe(subscriber: Subscriber, channel: string): void {
    const subscribers = this.channels.get(channel);
    if (!subscribers) return;

    subscribers.delete(subscriber);
    if (subscribers.size === 0) this.channels.delete(channel);
  }

  /** Removes a subscriber from every channel, e.g. when its socket closes. */
  remove(subscriber: Subscriber): void {
    for (const channel of [...this.channels.keys()]) this.unsubscribe(subscriber, channel);
  }

  /** Sends to everyone on the channel and returns how many subscribers were reached. */
  publish(channel: string, event: string, data: unknown, now: Date = new Date()): number {
    const subscribers = this.channels.get(channel);
    if (!subscribers) return 0;

    const message: OutgoingMessage = { type: "message", channel, event, data, sent_at: now.toISOString() };
    const frame = JSON.stringify(message);

    let delivered = 0;
    for (const subscriber of subscribers) {
      try {
        subscriber.send(frame);
        delivered += 1;
      } catch {
        // A socket that died mid-send is cleaned up by its own close handler.
      }
    }
    return delivered;
  }

  subscriberCount(channel: string): number {
    return this.channels.get(channel)?.size ?? 0;
  }

  stats(): { channels: number; subscriptions: number } {
    let subscriptions = 0;
    for (const subscribers of this.channels.values()) subscriptions += subscribers.size;
    return { channels: this.channels.size, subscriptions };
  }
}
