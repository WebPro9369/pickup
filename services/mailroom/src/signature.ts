import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-pickup-signature";

/**
 * Signs a webhook body the way Stripe and friends do:
 *
 *   X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
 *
 * Binding the timestamp into the signature lets the receiver reject replays of
 * old, otherwise valid, deliveries.
 */
export function sign(body: string, secret: string, timestamp: number = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${digest(body, secret, timestamp)}`;
}

export function verify(header: string | undefined, body: string, secret: string, toleranceSeconds = 300, now: number = Math.floor(Date.now() / 1000)): boolean {
  const parts = Object.fromEntries((header ?? "").split(",").map((part) => part.split("=", 2) as [string, string]));
  const timestamp = Number(parts.t);
  if (!Number.isInteger(timestamp) || !parts.v1) return false;
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;

  const presented = Buffer.from(parts.v1);
  const expected = Buffer.from(digest(body, secret, timestamp));
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function digest(body: string, secret: string, timestamp: number): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}
