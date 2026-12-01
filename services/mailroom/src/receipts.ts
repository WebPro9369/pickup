import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import type { Receipt } from "./mailroom.ts";
import { sign, SIGNATURE_HEADER } from "./signature.ts";

const ATTEMPTS = 4;
const RETRY_MS = 500;

/**
 * Posts delivery receipts to the customer's webhook URLs.
 *
 * Like most providers: signed, retried a few times, never guaranteed, sometimes
 * duplicated, and in no particular order. With several URLs configured, each
 * receipt starts at the next one in turn and falls back to the others.
 */
export class ReceiptSender {
  private next = 0;
  private readonly pending = new Set<Promise<void>>();
  private readonly urls: string[];
  private readonly secret: string;
  private readonly log: FastifyBaseLogger;
  private readonly send: typeof fetch;

  constructor(urls: string[], secret: string, log: FastifyBaseLogger, send: typeof fetch = fetch) {
    this.urls = urls;
    this.secret = secret;
    this.log = log;
    this.send = send;
  }

  /** Starts delivering `receipt` in the background. */
  dispatch(receipt: Receipt): void {
    if (this.urls.length === 0) return;

    const delivery = this.deliver(receipt).finally(() => this.pending.delete(delivery));
    this.pending.add(delivery);
  }

  /** Resolves when nothing is being delivered. Tests use this. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled(this.pending);
  }

  private async deliver(receipt: Receipt): Promise<void> {
    const body = JSON.stringify(receipt);
    const start = this.next++;

    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const url = this.urls[(start + attempt) % this.urls.length]!;
      try {
        const response = await this.send(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: sign(body, this.secret) },
          body,
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) {
          this.log.info({ receiptId: receipt.id, url }, `receipt ${receipt.type} for ${receipt.message.id} delivered`);
          return;
        }
      } catch {
        // Unreachable or too slow: try the next URL.
      }
      if (attempt < ATTEMPTS - 1) await sleep(RETRY_MS * (attempt + 1));
    }
    this.log.warn({ receiptId: receipt.id }, `receipt ${receipt.type} for ${receipt.message.id} given up - the customer will have to ask`);
  }
}
