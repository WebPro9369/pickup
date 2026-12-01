import type { ConnectionUser } from "./auth.ts";

/**
 * A family of channels that behave the same way, e.g. every `event:<id>`.
 * Adding a new kind of channel means adding an entry to `channelKinds`.
 */
export interface ChannelKind {
  name: string;
  /** Full-match pattern for channel names of this kind. Capture groups are passed to `authorize`. */
  pattern: RegExp;
  /** May `user` subscribe? `params` are the pattern's capture groups. */
  authorize(user: ConnectionUser, params: string[]): boolean;
  /** How much recent traffic is kept for clients that reconnect. `size: 0` keeps nothing. */
  history: { size: number; ttlMs: number };
  /** Whether subscribers are told who else is on the channel. */
  presence: boolean;
}

export const channelKinds: ChannelKind[] = [
  {
    // Everything happening on one event page: comments, roster changes, cancellation.
    name: "event",
    pattern: /^event:(\d+)$/,
    // Event pages are public, so any signed-in user may listen.
    authorize: () => true,
    history: { size: 50, ttlMs: 5 * 60_000 },
    presence: true,
  },
];

export interface ResolvedChannel {
  name: string;
  kind: ChannelKind;
  params: string[];
}

/** Finds the kind a channel name belongs to; null when no kind matches. */
export function resolveChannel(name: string, kinds: ChannelKind[] = channelKinds): ResolvedChannel | null {
  for (const kind of kinds) {
    const match = kind.pattern.exec(name);
    if (match) return { name, kind, params: match.slice(1) };
  }
  return null;
}
