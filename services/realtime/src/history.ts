import { randomUUID } from "node:crypto";

export interface StoredMessage {
  seq: number;
  event: string;
  data: unknown;
  sentAt: number;
}

export type Replay =
  /** Everything after the client's position is still here (possibly nothing). */
  | { status: "ok"; messages: StoredMessage[] }
  /** We cannot prove the client missed nothing; it must reload its state from Rails. */
  | { status: "resync" };

interface ChannelLog {
  /** Sequence number of the most recent message; 0 before the first. */
  seq: number;
  messages: StoredMessage[];
}

/**
 * Remembers recent messages per channel so a client that reconnects can catch
 * up instead of reloading.
 *
 * Every message on a channel gets the next sequence number, starting at 1.
 * Numbers are only meaningful within one `epoch` - one run of this process -
 * because a restart starts counting again. A client presents the epoch and the
 * last sequence number it saw; we either replay what it missed or tell it to
 * resync.
 */
export class ChannelHistory {
  /** Identifies this run of the process. Changes on every restart. */
  readonly epoch: string;
  private readonly logs = new Map<string, ChannelLog>();

  constructor(epoch: string = randomUUID()) {
    this.epoch = epoch;
  }

  /** Records a message and returns it with its sequence number. */
  append(channel: string, event: string, data: unknown, retain: { size: number; ttlMs: number }, now: number): StoredMessage {
    const log = this.log(channel);
    const message: StoredMessage = { seq: (log.seq += 1), event, data, sentAt: now };

    if (retain.size > 0) {
      log.messages.push(message);
      this.prune(log, retain, now);
    }
    return message;
  }

  /** Sequence number of the latest message on the channel (0 if there has been none). */
  currentSeq(channel: string): number {
    return this.logs.get(channel)?.seq ?? 0;
  }

  /**
   * What a client that last saw `lastSeq` (in `epoch`) needs in order to be
   * up to date.
   */
  since(channel: string, epoch: string, lastSeq: number, retain: { size: number; ttlMs: number }, now: number): Replay {
    // A different epoch means the numbers the client holds are from another life of this process.
    if (epoch !== this.epoch) return { status: "resync" };

    const log = this.log(channel);
    if (lastSeq > log.seq || lastSeq < 0) return { status: "resync" };
    if (lastSeq === log.seq) return { status: "ok", messages: [] };

    this.prune(log, retain, now);
    // The first message the client lacks must still be retained, or there is a hole.
    const oldest = log.messages[0];
    if (!oldest || oldest.seq > lastSeq + 1) return { status: "resync" };

    return { status: "ok", messages: log.messages.filter((message) => message.seq > lastSeq) };
  }

  retained(channel: string): number {
    return this.logs.get(channel)?.messages.length ?? 0;
  }

  private log(channel: string): ChannelLog {
    let log = this.logs.get(channel);
    if (!log) {
      log = { seq: 0, messages: [] };
      this.logs.set(channel, log);
    }
    return log;
  }

  private prune(log: ChannelLog, retain: { size: number; ttlMs: number }, now: number): void {
    const cutoff = now - retain.ttlMs;
    let drop = Math.max(log.messages.length - retain.size, 0);
    while (drop < log.messages.length && log.messages[drop]!.sentAt < cutoff) drop += 1;
    if (drop > 0) log.messages.splice(0, drop);
  }
}
