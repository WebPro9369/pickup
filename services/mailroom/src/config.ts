import type { FastifyServerOptions } from "fastify";
import { loggerOptions } from "./logging.ts";
import type { Channel, Chaos, RateLimit } from "./mailroom.ts";

export interface Config {
  port: number;
  /** API key callers present as a bearer token. */
  apiKey: string;
  /** Per channel: sends allowed per second across ALL callers, and how many may go back to back. */
  rateLimits: Record<Channel, RateLimit>;
  /** Where delivery receipts are POSTed. Several URLs are used in turn. Empty disables receipts. */
  receiptUrls: string[];
  /** Secret for the X-Pickup-Signature header on receipts. */
  receiptSecret: string;
  chaos: Chaos;
  logger: FastifyServerOptions["logger"];
}

const number = (value: string | undefined, fallback: number) => (value === undefined || value === "" ? fallback : Number(value));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: number(env.PORT, 4010),
    apiKey: env.MAILROOM_API_KEY ?? "dev-mailroom-key",
    // SMS is the expensive, tightly limited channel; push is cheap and fast.
    rateLimits: {
      email: { perSecond: number(env.MAILROOM_EMAIL_RATE_PER_SECOND, 5), burst: number(env.MAILROOM_EMAIL_RATE_BURST, 10) },
      push: { perSecond: number(env.MAILROOM_PUSH_RATE_PER_SECOND, 25), burst: number(env.MAILROOM_PUSH_RATE_BURST, 50) },
      sms: { perSecond: number(env.MAILROOM_SMS_RATE_PER_SECOND, 2), burst: number(env.MAILROOM_SMS_RATE_BURST, 5) },
    },
    receiptUrls: (env.MAILROOM_RECEIPT_URLS ?? "http://localhost:4002/provider/receipts,http://localhost:4003/provider/receipts")
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    receiptSecret: env.MAILROOM_RECEIPT_SECRET ?? "dev-mailroom-receipt-secret",
    chaos: {
      failureRate: number(env.MAILROOM_FAILURE_RATE, 0.1),
      ghostRate: number(env.MAILROOM_GHOST_RATE, 0.05),
      rejectRate: number(env.MAILROOM_REJECT_RATE, 0),
      bounceRate: number(env.MAILROOM_BOUNCE_RATE, 0.02),
      minLatencyMs: number(env.MAILROOM_MIN_LATENCY_MS, 30),
      maxLatencyMs: number(env.MAILROOM_MAX_LATENCY_MS, 400),
      minDeliveryMs: number(env.MAILROOM_MIN_DELIVERY_MS, 200),
      maxDeliveryMs: number(env.MAILROOM_MAX_DELIVERY_MS, 2000),
      maxLookupLagMs: number(env.MAILROOM_MAX_LOOKUP_LAG_MS, 2000),
      duplicateReceiptRate: number(env.MAILROOM_DUPLICATE_RECEIPT_RATE, 0.1),
      dropReceiptRate: number(env.MAILROOM_DROP_RECEIPT_RATE, 0.05),
    },
    logger: loggerOptions(env),
  };
}
