import type pg from "pg";
import { transaction, type Queryable } from "./db.ts";

export type NotificationStatus = "queued" | "sending" | "sent" | "failed";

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
  locked_by: string | null;
  locked_until: Date | null;
  last_error: string | null;
  provider_message_id: string | null;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
  failed_at: Date | null;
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

export interface QueueStats {
  queued: number;
  sending: number;
  sent: number;
  failed: number;
  /** Seconds the oldest due notification has been waiting; 0 when nothing is due. */
  oldest_due_seconds: number;
  webhooks_pending: number;
  webhooks_abandoned: number;
}

const ms = (value: number) => `${Math.max(Math.round(value), 0)} milliseconds`;

/**
 * All SQL lives here. Three rules hold throughout:
 *
 *  1. Time comes from Postgres (`now()`), never from this process, so several
 *     workers with slightly different clocks still agree on what is due.
 *  2. A worker only finishes a notification it still holds the lease for
 *     (`locked_by = $worker AND status = 'sending'`). If its lease ran out and
 *     someone else took over, its write matches nothing and reports `false`.
 *  3. A final status and its webhook event are written in one transaction.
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

  /**
   * Hands up to `limit` due notifications to `workerId` and starts their lease.
   *
   * Due means: queued and past its next_attempt_at, or stuck in `sending` under
   * a lease that has run out (its worker died or stalled). SKIP LOCKED lets
   * several workers claim at once without waiting on, or double-claiming, each
   * other's rows. Claiming counts as an attempt.
   */
  async claim(workerId: string, limit: number, leaseMs: number): Promise<Notification[]> {
    if (limit <= 0) return [];

    const { rows } = await this.pool.query<Notification>(
      `WITH claimed AS (
       UPDATE notifications
          SET status = 'sending',
              attempts = attempts + 1,
              locked_by = $1,
              locked_until = now() + $2::interval,
              updated_at = now()
        WHERE id IN (
                SELECT id
                  FROM notifications
                 WHERE (status = 'queued' AND next_attempt_at <= now())
                    OR (status = 'sending' AND locked_until < now())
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

  /** The provider accepted the e-mail. */
  markSent(id: string, workerId: string, providerMessageId: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = 'sent', sent_at = now(), provider_message_id = $3, last_error = NULL,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status = 'sending'
          RETURNING *`,
        [id, workerId, providerMessageId]
      );
      if (!rows[0]) return false;

      await this.recordEvent(client, "notification.sent", rows[0]);
      return true;
    });
  }

  /** The send did not work; try again after `delayMs`. */
  async retryLater(id: string, workerId: string, error: string, delayMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications
          SET status = 'queued', next_attempt_at = now() + $4::interval, last_error = $3,
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status = 'sending'`,
      [id, workerId, error, ms(delayMs)]
    );
    return rowCount === 1;
  }

  /** Out of attempts. */
  markFailed(id: string, workerId: string, error: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = 'failed', failed_at = now(), last_error = $3,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status = 'sending'
          RETURNING *`,
        [id, workerId, error]
      );
      if (!rows[0]) return false;

      await this.recordEvent(client, "notification.failed", rows[0]);
      return true;
    });
  }

  /**
   * Gives a claimed notification back untouched, e.g. when the worker is
   * shutting down before it got to send. The claim's attempt is refunded.
   */
  async release(id: string, workerId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications
          SET status = 'queued', attempts = GREATEST(attempts - 1, 0),
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status = 'sending'`,
      [id, workerId]
    );
    return rowCount === 1;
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

  async stats(): Promise<QueueStats> {
    const { rows } = await this.pool.query<Record<keyof QueueStats, string>>(
      `SELECT
         (SELECT count(*) FROM notifications WHERE status = 'queued')  AS queued,
         (SELECT count(*) FROM notifications WHERE status = 'sending') AS sending,
         (SELECT count(*) FROM notifications WHERE status = 'sent')    AS sent,
         (SELECT count(*) FROM notifications WHERE status = 'failed')  AS failed,
         (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(next_attempt_at)), 0)
            FROM notifications WHERE status = 'queued' AND next_attempt_at <= now()) AS oldest_due_seconds,
         (SELECT count(*) FROM webhook_events WHERE delivered_at IS NULL AND abandoned_at IS NULL) AS webhooks_pending,
         (SELECT count(*) FROM webhook_events WHERE abandoned_at IS NOT NULL) AS webhooks_abandoned`
    );
    const row = rows[0]!;
    return {
      queued: Number(row.queued),
      sending: Number(row.sending),
      sent: Number(row.sent),
      failed: Number(row.failed),
      oldest_due_seconds: Math.round(Number(row.oldest_due_seconds)),
      webhooks_pending: Number(row.webhooks_pending),
      webhooks_abandoned: Number(row.webhooks_abandoned),
    };
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  private async recordEvent(db: Queryable, type: string, notification: Notification): Promise<void> {
    await db.query("INSERT INTO webhook_events (notification_id, type, payload) VALUES ($1, $2, $3)", [
      notification.id,
      type,
      { type, occurred_at: notification.updated_at.toISOString(), notification: summarize(notification) },
    ]);
  }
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
    failed_at: notification.failed_at?.toISOString() ?? null,
  };
}
