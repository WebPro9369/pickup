import type pg from "pg";
import { transaction, type Queryable } from "./db.ts";

export type NotificationStatus = "queued" | "sending" | "verifying" | "sent" | "delivered" | "bounced" | "failed";

/** Statuses a notification never leaves. */
export const FINAL_STATUSES: readonly NotificationStatus[] = ["delivered", "bounced", "failed"];

export interface Recipient {
  user_id: number;
  email: string;
  name?: string;
}

export interface Notification {
  id: string;
  reference: string | null;
  recipient: Recipient;
  template: string;
  data: Record<string, unknown>;
  subject: string;
  body: string;
  status: NotificationStatus;
  attempts: number;
  next_attempt_at: Date;
  attempted_at: Date | null;
  verify_at: Date | null;
  locked_by: string | null;
  locked_until: Date | null;
  last_error: string | null;
  provider_message_id: string | null;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
  delivered_at: Date | null;
  bounced_at: Date | null;
  failed_at: Date | null;
}

/** A notification handed to a worker so it can ask the provider what became of it. */
export interface Verification extends Notification {
  /** Milliseconds since the send attempt in question started, by the database clock. */
  attempt_age_ms: number;
  /** Milliseconds since the provider accepted it (only when status is `sent`). */
  sent_age_ms: number | null;
}

export interface NewNotification {
  reference?: string | null;
  recipient: Recipient;
  template: string;
  data: Record<string, unknown>;
  subject: string;
  body: string;
}

export interface WebhookEvent {
  id: string;
  notification_id: string;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
}

/** What the provider says became of a message, from a receipt or from asking. */
export interface ProviderOutcome {
  status: "delivered" | "bounced";
  providerMessageId: string;
  /** Our notification id, as echoed back by the provider. */
  reference?: string | null;
  occurredAt?: Date;
  reason?: string | null;
}

export type OutcomeResult = "applied" | "already_final" | "unknown_message";

export interface QueueStats {
  queued: number;
  sending: number;
  verifying: number;
  sent: number;
  delivered: number;
  bounced: number;
  failed: number;
  /** Seconds the oldest due notification has been waiting; 0 when nothing is due. */
  oldest_due_seconds: number;
  webhooks_pending: number;
  webhooks_abandoned: number;
}

const ms = (value: number) => `${Math.max(Math.round(value), 0)} milliseconds`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * All SQL lives here. Four rules hold throughout:
 *
 *  1. Time comes from Postgres (`now()`), never from this process, so several
 *     instances with slightly different clocks still agree on what is due.
 *  2. A worker only settles a notification it still holds the lease for
 *     (`locked_by = $worker`, in the status it claimed it in). If its lease ran
 *     out and someone else took over, its write matches nothing and reports
 *     `false`.
 *  3. Facts from the provider (a receipt, a lookup result) are applied without
 *     a lease: they are true whoever holds the row. They never move a
 *     notification out of a final status.
 *  4. A status the caller cares about and its webhook event are written in one
 *     transaction.
 */
export class NotificationStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async enqueue(input: NewNotification): Promise<Notification> {
    const { rows } = await this.pool.query<Notification>(
      `INSERT INTO notifications (reference, recipient, template, data, subject, body)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.reference ?? null, input.recipient, input.template, input.data, input.subject, input.body]
    );
    return rows[0]!;
  }

  async find(id: string): Promise<Notification | null> {
    const { rows } = await this.pool.query<Notification>("SELECT * FROM notifications WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  // --- Sending ---------------------------------------------------------------

  /** How many notifications are due to be sent right now, counting no further than `limit`. */
  async dueCount(limit: number): Promise<number> {
    const { rows } = await this.pool.query<{ due: string }>(
      "SELECT count(*) AS due FROM (SELECT 1 FROM notifications WHERE status = 'queued' AND next_attempt_at <= now() LIMIT $1) AS due",
      [limit]
    );
    return Number(rows[0]!.due);
  }

  /**
   * Hands up to `limit` due notifications to `workerId` and starts their lease.
   * SKIP LOCKED lets several workers claim at once without waiting on, or
   * double-claiming, each other's rows. Claiming counts as an attempt.
   */
  async claim(workerId: string, limit: number, leaseMs: number): Promise<Notification[]> {
    if (limit <= 0) return [];

    const { rows } = await this.pool.query<Notification>(
      `WITH claimed AS (
       UPDATE notifications
          SET status = 'sending',
              attempts = attempts + 1,
              attempted_at = now(),
              locked_by = $1,
              locked_until = now() + $2::interval,
              updated_at = now()
        WHERE id IN (
                SELECT id
                  FROM notifications
                 WHERE status = 'queued' AND next_attempt_at <= now()
                 ORDER BY next_attempt_at, created_at
                 LIMIT $3
                   FOR UPDATE SKIP LOCKED
              )
        RETURNING *
       )
       SELECT * FROM claimed ORDER BY next_attempt_at, created_at`,
      [workerId, ms(leaseMs), limit]
    );
    return rows;
  }

  /**
   * The provider accepted the e-mail. Delivery is still to come; if no receipt
   * has arrived after `receiptTimeoutMs`, a worker will go and ask.
   */
  markSent(id: string, workerId: string, providerMessageId: string, receiptTimeoutMs: number): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = 'sent', sent_at = now(), provider_message_id = $3, last_error = NULL,
                verify_at = now() + $4::interval,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')
          RETURNING *`,
        [id, workerId, providerMessageId, ms(receiptTimeoutMs)]
      );
      if (!rows[0]) return false;

      await this.recordEvent(client, "notification.sent", rows[0]);
      return true;
    });
  }

  /**
   * Nothing was sent; try again after `delayMs`. With `refundAttempt`, the try
   * does not count against the notification (it was turned away for our
   * sending rate, not for anything about this e-mail).
   */
  async retryLater(id: string, workerId: string, error: string, delayMs: number, options: { refundAttempt?: boolean } = {}): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications
          SET status = 'queued', next_attempt_at = now() + $4::interval, last_error = $3,
              attempts = attempts - $5::int, verify_at = NULL,
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')`,
      [id, workerId, error, ms(delayMs), options.refundAttempt ? 1 : 0]
    );
    return rowCount === 1;
  }

  /** Nothing was sent and nothing will be: out of attempts, or the provider will never take it. */
  markFailed(id: string, workerId: string, error: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = 'failed', failed_at = now(), last_error = $3, verify_at = NULL,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')
          RETURNING *`,
        [id, workerId, error]
      );
      if (!rows[0]) return false;

      await this.recordEvent(client, "notification.failed", rows[0]);
      return true;
    });
  }

  /**
   * We cannot tell whether the provider accepted the e-mail. Park it until
   * `verifyInMs` from now, when the provider's search can be trusted to show it.
   */
  async markUnknown(id: string, workerId: string, error: string, verifyInMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications
          SET status = 'verifying', verify_at = now() + $4::interval, last_error = $3,
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status = 'sending'`,
      [id, workerId, error, ms(verifyInMs)]
    );
    return rowCount === 1;
  }

  // --- Verifying -------------------------------------------------------------

  /**
   * Hands `workerId` up to `limit` notifications whose fate has to be looked up:
   *
   *  - `verifying` and due: a send whose outcome was unknown;
   *  - `sending` under an expired lease: the worker died or stalled mid-send,
   *    which is the same uncertainty, so it becomes `verifying`;
   *  - `sent` and due: accepted long enough ago that the receipt is overdue.
   */
  async claimForVerification(workerId: string, limit: number, leaseMs: number): Promise<Verification[]> {
    if (limit <= 0) return [];

    const { rows } = await this.pool.query<Verification>(
      `WITH claimed AS (
       UPDATE notifications
          SET status = CASE WHEN status = 'sending' THEN 'verifying' ELSE status END,
              -- A row taken over from a dead sender has no verify_at yet. Give it one, so that
              -- if this verifier dies too, the row is still due once the new lease runs out.
              verify_at = COALESCE(verify_at, now()),
              locked_by = $1,
              locked_until = now() + $2::interval,
              updated_at = now()
        WHERE id IN (
                SELECT id
                  FROM notifications
                 WHERE (status = 'sending' AND locked_until < now())
                    OR (status IN ('verifying', 'sent') AND verify_at <= now() AND (locked_until IS NULL OR locked_until < now()))
                 ORDER BY COALESCE(verify_at, locked_until)
                 LIMIT $3
                   FOR UPDATE SKIP LOCKED
              )
        RETURNING *
       )
       SELECT *,
              EXTRACT(EPOCH FROM (now() - COALESCE(attempted_at, created_at))) * 1000 AS attempt_age_ms,
              EXTRACT(EPOCH FROM (now() - sent_at)) * 1000 AS sent_age_ms
         FROM claimed
        ORDER BY COALESCE(verify_at, locked_until)`,
      [workerId, ms(leaseMs), limit]
    );
    return rows.map((row) => ({ ...row, attempt_age_ms: Number(row.attempt_age_ms), sent_age_ms: row.sent_age_ms === null ? null : Number(row.sent_age_ms) }));
  }

  /** Not settled yet: look again in `delayMs`, or never (`null`) if we have waited long enough. */
  async verifyLater(id: string, workerId: string, delayMs: number | null, note?: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications
          SET verify_at = CASE WHEN $3::interval IS NULL THEN NULL ELSE now() + $3::interval END,
              last_error = COALESCE($4, last_error),
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status IN ('verifying', 'sent')`,
      [id, workerId, delayMs === null ? null : ms(delayMs), note ?? null]
    );
    return rowCount === 1;
  }

  /**
   * Records what the provider says finally happened to a message. Used for
   * receipts and for lookups alike; neither needs a lease, because the fact is
   * true whoever holds the row.
   *
   * The message is matched by the provider's id, or by our own id echoed back
   * as `reference` - which is what makes a receipt usable even when it beats
   * the send's own answer home, or follows a send we never heard back from.
   */
  applyOutcome(outcome: ProviderOutcome): Promise<OutcomeResult> {
    const reference = outcome.reference && UUID.test(outcome.reference) ? outcome.reference : null;

    return transaction(this.pool, async (client) => {
      const { rows: found } = await client.query<Notification>(
        "SELECT * FROM notifications WHERE provider_message_id = $1 OR id = $2::uuid ORDER BY (provider_message_id = $1) DESC NULLS LAST LIMIT 1 FOR UPDATE",
        [outcome.providerMessageId, reference]
      );
      const notification = found[0];
      if (!notification) return "unknown_message";
      if (FINAL_STATUSES.includes(notification.status)) return "already_final";

      const at = outcome.occurredAt ?? new Date();
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = $2,
                provider_message_id = COALESCE(provider_message_id, $3),
                sent_at = COALESCE(sent_at, $4),
                delivered_at = CASE WHEN $2 = 'delivered' THEN $4::timestamptz END,
                bounced_at = CASE WHEN $2 = 'bounced' THEN $4::timestamptz END,
                last_error = CASE WHEN $2 = 'bounced' THEN $5 END,
                verify_at = NULL, locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [notification.id, outcome.status, outcome.providerMessageId, at, outcome.reason ?? "bounced"]
      );
      await this.recordEvent(client, `notification.${outcome.status}`, rows[0]!);
      return "applied";
    });
  }

  // --- Webhook outbox --------------------------------------------------------

  /** Claims undelivered webhook events, oldest first, hiding them from other dispatchers for `leaseMs`. */
  async claimEvents(limit: number, leaseMs: number): Promise<WebhookEvent[]> {
    const { rows } = await this.pool.query<WebhookEvent>(
      `WITH claimed AS (
       UPDATE webhook_events
          SET attempts = attempts + 1, locked_until = now() + $2::interval
        WHERE id IN (
                SELECT id
                  FROM webhook_events
                 WHERE delivered_at IS NULL AND abandoned_at IS NULL
                   AND next_attempt_at <= now()
                   AND (locked_until IS NULL OR locked_until < now())
                 ORDER BY next_attempt_at, created_at
                 LIMIT $1
                   FOR UPDATE SKIP LOCKED
              )
        RETURNING id, notification_id, type, payload, attempts, created_at
       )
       SELECT * FROM claimed ORDER BY created_at`,
      [limit, ms(leaseMs)]
    );
    return rows;
  }

  async markEventDelivered(id: string): Promise<void> {
    await this.pool.query("UPDATE webhook_events SET delivered_at = now(), locked_until = NULL, last_error = NULL WHERE id = $1", [id]);
  }

  async retryEventLater(id: string, error: string, delayMs: number): Promise<void> {
    await this.pool.query(
      "UPDATE webhook_events SET next_attempt_at = now() + $3::interval, locked_until = NULL, last_error = $2 WHERE id = $1",
      [id, error, ms(delayMs)]
    );
  }

  async abandonEvent(id: string, error: string): Promise<void> {
    await this.pool.query("UPDATE webhook_events SET abandoned_at = now(), locked_until = NULL, last_error = $2 WHERE id = $1", [id, error]);
  }

  // --- Introspection ---------------------------------------------------------

  async stats(): Promise<QueueStats> {
    const { rows } = await this.pool.query<{ status: NotificationStatus; total: string }>(
      "SELECT status, count(*) AS total FROM notifications GROUP BY status"
    );
    const counts = Object.fromEntries(rows.map((row) => [row.status, Number(row.total)])) as Partial<Record<NotificationStatus, number>>;

    const { rows: extra } = await this.pool.query<{ oldest: string; pending: string; abandoned: string }>(
      `SELECT
         (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(next_attempt_at)), 0)
            FROM notifications WHERE status = 'queued' AND next_attempt_at <= now()) AS oldest,
         (SELECT count(*) FROM webhook_events WHERE delivered_at IS NULL AND abandoned_at IS NULL) AS pending,
         (SELECT count(*) FROM webhook_events WHERE abandoned_at IS NOT NULL) AS abandoned`
    );

    return {
      queued: counts.queued ?? 0,
      sending: counts.sending ?? 0,
      verifying: counts.verifying ?? 0,
      sent: counts.sent ?? 0,
      delivered: counts.delivered ?? 0,
      bounced: counts.bounced ?? 0,
      failed: counts.failed ?? 0,
      oldest_due_seconds: Math.round(Number(extra[0]!.oldest)),
      webhooks_pending: Number(extra[0]!.pending),
      webhooks_abandoned: Number(extra[0]!.abandoned),
    };
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  private async recordEvent(db: Queryable, type: string, notification: Notification): Promise<void> {
    await db.query("INSERT INTO webhook_events (notification_id, type, payload) VALUES ($1, $2, $3)", [
      notification.id,
      type,
      { type, occurred_at: happenedAt(type, notification).toISOString(), notification: summarize(notification) },
    ]);
  }
}

/** When the thing an event reports actually happened - not when we got round to writing it down. */
function happenedAt(type: string, notification: Notification): Date {
  const at = {
    "notification.sent": notification.sent_at,
    "notification.delivered": notification.delivered_at,
    "notification.bounced": notification.bounced_at,
    "notification.failed": notification.failed_at,
  }[type];
  return at ?? notification.updated_at;
}

/** What callers get to see of a notification: its status, not its contents. */
export function summarize(notification: Notification) {
  return {
    id: notification.id,
    reference: notification.reference,
    template: notification.template,
    status: notification.status,
    attempts: notification.attempts,
    last_error: notification.last_error,
    created_at: notification.created_at.toISOString(),
    sent_at: notification.sent_at?.toISOString() ?? null,
    delivered_at: notification.delivered_at?.toISOString() ?? null,
    bounced_at: notification.bounced_at?.toISOString() ?? null,
    failed_at: notification.failed_at?.toISOString() ?? null,
  };
}
