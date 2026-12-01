import type { ConnectionUser } from "./auth.ts";
import type { ResolvedChannel } from "./channels.ts";
import { ChannelHistory, type StoredMessage } from "./history.ts";

/** Anything that can receive a frame. A Connection in production, a fake in tests. */
export interface Subscriber {
  readonly user: ConnectionUser;
  /** Returns false when the frame could not be handed over (the subscriber is gone or too slow). */
  send(frame: object): boolean;
}

export interface Member {
  id: string;
  name?: string;
}

export interface Resume {
  epoch: string;
  lastSeq: number;
}

export interface Subscription {
  /** Latest sequence number on the channel at the moment of subscribing. */
  seq: number;
  epoch: string;
  /** Who is on the channel, the new subscriber included. Only for channel kinds with presence. */
  members?: Member[];
  /**
   * Result of the client's resume request, if it made one:
   * the messages it missed, or "resync" when they can no longer be reconstructed.
   */
  replay?: StoredMessage[] | "resync";
}

interface ChannelState {
  channel: ResolvedChannel;
  subscribers: Set<Subscriber>;
  /** user id -> how many of that user's connections are subscribed, plus the name to show. */
  members: Map<string, { name?: string; connections: number }>;
}

export function messageFrame(channel: string, message: StoredMessage) {
  return {
    type: "message",
    channel,
    seq: message.seq,
    event: message.event,
    data: message.data,
    sent_at: new Date(message.sentAt).toISOString(),
  };
}

/**
 * In-memory pub/sub: who listens to what, who is present, and what was said recently.
 *
 * Everything here is synchronous on purpose. Node runs one callback at a time,
 * so as long as no method awaits, "subscribe, read the current seq, replay" and
 * "publish" cannot interleave - which is what makes resume gap-free.
 */
export class Hub {
  readonly history: ChannelHistory;
  private readonly channels = new Map<string, ChannelState>();
  private readonly now: () => number;

  constructor(history: ChannelHistory = new ChannelHistory(), now: () => number = Date.now) {
    this.history = history;
    this.now = now;
  }

  subscribe(subscriber: Subscriber, channel: ResolvedChannel, resume?: Resume): Subscription {
    const state = this.state(channel);
    const { kind, name } = channel;
    const subscription: Subscription = { seq: this.history.currentSeq(name), epoch: this.history.epoch };

    if (resume) {
      const replay = this.history.since(name, resume.epoch, resume.lastSeq, kind.history, this.now());
      subscription.replay = replay.status === "ok" ? replay.messages : "resync";
    }

    if (!state.subscribers.has(subscriber)) {
      state.subscribers.add(subscriber);
      if (kind.presence) this.arrive(state, subscriber);
    }
    if (kind.presence) subscription.members = this.membersOf(state);

    return subscription;
  }

  unsubscribe(subscriber: Subscriber, channelName: string): boolean {
    const state = this.channels.get(channelName);
    if (!state || !state.subscribers.delete(subscriber)) return false;

    if (state.channel.kind.presence) this.depart(state, subscriber);
    if (state.subscribers.size === 0) this.channels.delete(channelName);
    return true;
  }

  /** Removes a subscriber from every channel, e.g. when its socket closes. */
  remove(subscriber: Subscriber): void {
    for (const name of [...this.channels.keys()]) this.unsubscribe(subscriber, name);
  }

  /**
   * Numbers the message, keeps it for replay, and sends it to everyone on the
   * channel. Returns the sequence number and how many subscribers took it.
   */
  publish(channel: ResolvedChannel, event: string, data: unknown): { seq: number; delivered: number } {
    const message = this.history.append(channel.name, event, data, channel.kind.history, this.now());
    const delivered = this.broadcast(this.channels.get(channel.name), messageFrame(channel.name, message));
    return { seq: message.seq, delivered };
  }

  subscriberCount(channelName: string): number {
    return this.channels.get(channelName)?.subscribers.size ?? 0;
  }

  members(channelName: string): Member[] {
    const state = this.channels.get(channelName);
    return state ? this.membersOf(state) : [];
  }

  stats(): { channels: number; subscriptions: number } {
    let subscriptions = 0;
    for (const state of this.channels.values()) subscriptions += state.subscribers.size;
    return { channels: this.channels.size, subscriptions };
  }

  private state(channel: ResolvedChannel): ChannelState {
    let state = this.channels.get(channel.name);
    if (!state) {
      state = { channel, subscribers: new Set(), members: new Map() };
      this.channels.set(channel.name, state);
    }
    return state;
  }

  private broadcast(state: ChannelState | undefined, frame: object, except?: Subscriber): number {
    if (!state) return 0;

    let delivered = 0;
    // Copy first: a failed send may close the socket and unsubscribe it while we iterate.
    for (const subscriber of [...state.subscribers]) {
      if (subscriber === except) continue;
      try {
        if (subscriber.send(frame)) delivered += 1;
      } catch {
        // A socket that died mid-send is cleaned up by its own close handler.
      }
    }
    return delivered;
  }

  /** A user counts as present once, however many tabs they have open. */
  private arrive(state: ChannelState, subscriber: Subscriber): void {
    const { id, name } = subscriber.user;
    const member = state.members.get(id);
    if (member) {
      member.connections += 1;
      return;
    }

    state.members.set(id, { name, connections: 1 });
    this.broadcast(state, { type: "presence", channel: state.channel.name, joined: [{ id, name }], left: [], count: state.members.size }, subscriber);
  }

  private depart(state: ChannelState, subscriber: Subscriber): void {
    const { id, name } = subscriber.user;
    const member = state.members.get(id);
    if (!member) return;

    member.connections -= 1;
    if (member.connections > 0) return;

    state.members.delete(id);
    this.broadcast(state, { type: "presence", channel: state.channel.name, joined: [], left: [{ id, name }], count: state.members.size });
  }

  private membersOf(state: ChannelState): Member[] {
    return [...state.members].map(([id, { name }]) => ({ id, name }));
  }
}
