import type { ConnectionUser } from "./auth.ts";

// Channels that exist today:
//   event:<id>  - everything happening on one event page (comments, roster changes).
const EVENT_CHANNEL = /^event:\d+$/;

export function isValidChannel(channel: string): boolean {
  return EVENT_CHANNEL.test(channel);
}

/** Whether `user` may subscribe to `channel`. Event pages are public, so any signed-in user may. */
export function canSubscribe(_user: ConnectionUser, channel: string): boolean {
  return isValidChannel(channel);
}
