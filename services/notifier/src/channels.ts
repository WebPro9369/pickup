/** The ways a notification can reach someone. Mirrors what the provider carries. */
export const CHANNELS = ["email", "push", "sms"] as const;
export type Channel = (typeof CHANNELS)[number];

export function isChannel(value: unknown): value is Channel {
  return typeof value === "string" && (CHANNELS as readonly string[]).includes(value);
}

export interface Recipient {
  user_id: number;
  email?: string;
  name?: string;
  /** For SMS, in international format: +15551230001. */
  phone?: string;
  /** For push: the device token the mobile app registered. */
  push_token?: string;
}

/** Where a recipient can be reached on a channel, or null if they cannot. */
export function addressFor(recipient: Recipient, channel: Channel): string | null {
  const address = { email: recipient.email, push: recipient.push_token, sms: recipient.phone }[channel];
  return address ? normalizeAddress(channel, address) : null;
}

/** The form in which addresses are compared and stored. E-mail is case-insensitive in practice. */
export function normalizeAddress(channel: Channel, address: string): string {
  const trimmed = address.trim();
  return channel === "email" ? trimmed.toLowerCase() : trimmed;
}
