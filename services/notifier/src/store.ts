import type pg from "pg";
import { CHANNELS, normalizeAddress, type Channel, type Recipient } from "./channels.ts";
import { transaction, type Queryable } from "./db.ts";
import { DIGEST_TEMPLATE, type Composed, type DigestItem } from "./templates.ts";

export type { Recipient } from "./channels.ts";

// --- Types ---------------------------------------------------------------------

/**
 * How a notification stands overall.
 *
 *   held         waiting for its digest window to close; nothing has been tried yet
 *   pending      still trying
 *   delivered    some channel got through                                   (final)
 *   unconfirmed  a provider took it but delivery was never confirmed;
 *                closed, though a late receipt can still make it delivered
 *   failed       no channel got through - a "dead letter"                  (final, until replayed)
 *
 * A notification that was merged into a digest (`merged_into`) has no deliveries
 * of its own: its status is a copy of the digest's.
 */
export type NotificationStatus = "held" | "pending" | "delivered" | "unconfirmed" | "failed";

/**
 * How one channel's attempt stands.
 *
 *   queued       waiting for its turn, or for a retry's backoff to pass
 *   sending      a worker holds the lease and is calling the provider
 *   verifying    the send's outcome is unknown; the provider must be asked
 *   sent         the provider accepted it; delivery not yet confirmed
 *   delivered    it arrived
 *   bounced      the provider could not deliver it
 *   unconfirmed  accepted, but we stopped waiting for confirmation
 *   failed       the provider never took it
 *   suppressed   never queued: the address is on the suppression list
 *   skipped      never queued: the recipient has no address for this channel
 *   cancelled    was queued, but another channel delivered first
 */
export type DeliveryStatus =
  | "queued" | "sending" | "verifying" | "sent"
  | "delivered" | "bounced" | "unconfirmed" | "failed"
  | "suppressed" | "skipped" | "cancelled";

/** A delivery in one of these may still reach the recipient: the notification must wait for it. */
const IN_FLIGHT: readonly DeliveryStatus[] = ["queued", "sending", "verifying", "sent"];
/** Statuses a delivery never leaves - except `unconfirmed`, which a late provider fact may still settle. */
const SETTLED: readonly DeliveryStatus[] = ["delivered", "bounced", "failed", "suppressed", "skipped", "cancelled"];

export interface Notification {
  id: string;
  reference: string | null;
  recipient: Recipient;
  template: string;
  data: Record<string, unknown>;
  group_key: string | null;
  plan: Channel[];
  fallback_after_ms: number | null;
  step: number;
  run: number;
  escalate_at: Date | null;
  status: NotificationStatus;
  delivered_via: Channel | null;
  last_error: string | null;
  /** "<user id>:<caller's key>". Held notifications with the same value are digested together. */
  digest_key: string | null;
  /** While held: when this notification's window closes. */
  release_at: Date | null;
  /** For a member of a digest: the digest notification that carries it. */
  merged_into: string | null;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
  delivered_at: Date | null;
  failed_at: Date | null;
}

export interface Delivery {
  id: string;
  notification_id: string;
  channel: Channel;
  address: string | null;
  subject: string | null;
  body: string;
  run: number;
  step: number;
  group_key: string | null;
  status: DeliveryStatus;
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

/** A delivery handed to a worker so it can ask the provider what became of it. */
export interface Verification extends Delivery {
  /** Milliseconds since the send attempt in question started, by the database clock. */
  attempt_age_ms: number;
  /** Milliseconds since the provider accepted it (only when status is `sent`). */
  sent_age_ms: number | null;
}

export interface NotificationDetails extends Notification {
  /**
   * Every delivery of the current run, in the order the channels were started.
   * For a member of a digest these are the digest's deliveries.
   */
  deliveries: Delivery[];
}

/** What became of one digest bucket when its window closed. */
export interface ReleasedBucket {
  key: string;
  /** How many notifications were in it. */
  size: number;
  /** The digest created to carry them, or null when a lone notification was released as itself. */
  digestId: string | null;
}

export interface NewNotification {
  reference?: string | null;
  recipient: Recipient;
  template: string;
  data: Record<string, unknown>;
  /** Channels to try, in order. Defaults to e-mail only. */
  channels?: Channel[];
  /** Start the next channel as well if nothing was delivered after this long. */
  fallbackAfterMs?: number | null;
  /** Deliveries of different groups take turns; see `claim`. */
  group?: string | null;
  /**
   * Hold this notification for up to `windowMs` and send it together with any
   * others for the same recipient that carry the same `key`.
   */
  digest?: { key: string; windowMs: number } | null;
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
  /** Our delivery id, as echoed back by the provider. */
  reference?: string | null;
  occurredAt?: Date;
  reason?: string | null;
  /** For a bounce: the address itself is no good, so it should be suppressed. */
  hard?: boolean;
}

export type OutcomeResult = "applied" | "already_final" | "unknown_message";

export interface Suppression {
  channel: Channel;
  address: string;
  reason: string;
  source: string;
  delivery_id: string | null;
  created_at: Date;
}

export interface PurgeResult {
  notifications: number;
  webhook_events: number;
}

export interface QueueStats {
  /** What callers asked for, by status. Digests themselves are not counted: their members are. */
  notifications: Record<NotificationStatus, number>;
  /** How many digests have been created (and not yet purged). */
  digests: number;
  /** Per channel: how many deliveries are in each status, how many are due now, and how long the oldest has waited. */
  channels: Record<Channel, { due: number; oldest_due_seconds: number } & Partial<Record<DeliveryStatus, number>>>;
  suppressions: number;
  webhooks_pending: number;
  webhooks_abandoned: number;
  maintenance: Record<string, { last_run_at: string | null; last_result: unknown }>;
}

/** Where the store writes its own log lines. Fastify's logger fits; so does `console`. */
export interface StoreLog {
  info(message: string): void;
  error(message: string): void;
}

export interface StoreOptions {
  log?: StoreLog;
  /**
   * Log every operation as it runs: which one, with what, what came back and
   * how long it took. Off by default - at one line per query it is a lot.
   */
  trace?: boolean;
}

// With tracing on: how often the operations that found nothing to do are summed up in one line.
const IDLE_SUMMARY_EVERY_MS = 10_000;
// Operations that are not worth a line of their own even when tracing.
const UNTRACED = new Set(["constructor", "installTracing", "noteIdle", "ping"]);

/** Turns a notification and a channel into an address and content, or null if the recipient has no such address. */
export type Compose = (notification: Pick<Notification, "recipient" | "template" | "data">, channel: Channel) => Composed | null;

const ms = (value: number) => `${Math.max(Math.round(value), 0)} milliseconds`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * All SQL lives here. Seven rules hold throughout:
 *
 *  1. Time comes from Postgres (`now()`), never from this process, so several
 *     instances with slightly different clocks still agree on what is due.
 *  2. A worker only settles a delivery it still holds the lease for
 *     (`locked_by = $worker`, in the status it claimed it in). If its lease ran
 *     out and someone else took over, its write matches nothing and reports
 *     `false`.
 *  3. Facts from the provider (a receipt, a lookup result) are applied without
 *     a lease: they are true whoever holds the row. They never move a delivery
 *     out of a settled status.
 *  4. Whenever a delivery changes in a way that matters to its notification,
 *     the notification is brought up to date in the same transaction
 *     (`progress`): the plan moves on, the overall status changes, and the
 *     webhook event for the caller is written.
 *  5. Lock order is delivery first, then its notification - never the other
 *     way round with a blocking lock. Code that holds a notification and needs
 *     to touch sibling deliveries skips any that are locked.
 *  6. Only deliveries of the notification's current `run` count. A replay
 *     starts a new run; what stragglers of an old run do is recorded on them
 *     and otherwise ignored.
 *  7. A digest stands for its members. It has the deliveries; they have the
 *     caller's references. Whatever is reported about a digest is reported
 *     once per member instead, and each member's status is kept a copy of
 *     the digest's (`recordEvent`).
 */
export class NotificationStore {
  private readonly pool: pg.Pool;
  private readonly compose: Compose;
  private readonly log: StoreLog | null;
  /** While tracing: how many times each operation has come back empty since the last summary. */
  private idle = new Map<string, number>();
  private idleSince = performance.now();

  constructor(pool: pg.Pool, compose: Compose, options: StoreOptions = {}) {
    this.pool = pool;
    this.compose = compose;
    this.log = options.log ?? null;

    const operations = Object.getOwnPropertyNames(NotificationStore.prototype).filter((name) => !UNTRACED.has(name));
    if (options.trace) this.installTracing(operations);
    // One line at start-up, so there is no doubt this file is loaded and in use.
    this.log?.info(
      `store.ts: NotificationStore ready with ${operations.length} operations; ` +
        (options.trace ? "tracing is on, so every one of them is logged as it runs" : "start with TRACE_STORE=1 to log each one as it runs")
    );
  }

  // --- Tracing -------------------------------------------------------------------

  /**
   * Replaces each operation on this instance with a version that logs the call:
   *
   *   store.ts: claim("notifier-4002", "email", 4, 30000) -> 2 row(s) in 3ms
   *
   * Internal steps (`progress`, `conclude`, `startNextChannel`, ...) are traced
   * too, so a single request shows up as the chain of things it set off.
   *
   * The worker polls several operations about once a second, and most of the
   * time they find nothing. Logging each of those would bury everything else,
   * so a call that comes back empty is only counted (`noteIdle`), and the
   * counts are printed in one line every ten seconds.
   */
  private installTracing(operations: string[]): void {
    const self = this as unknown as Record<string, (...args: unknown[]) => unknown>;

    for (const name of operations) {
      const original = self[name]!.bind(this);

      self[name] = (...args: unknown[]) => {
        const startedAt = performance.now();
        const finish = (result: unknown, failed = false) => {
          const ms = Math.round(performance.now() - startedAt);
          if (failed) this.log?.error(`store.ts: ${name}(${describeArgs(args)}) threw after ${ms}ms: ${(result as Error).message}`);
          else if (cameBackEmpty(result)) this.noteIdle(name);
          else this.log?.info(`store.ts: ${name}(${describeArgs(args)}) -> ${describeResult(result)} in ${ms}ms`);
        };

        const outcome = original(...args);
        if (!(outcome instanceof Promise)) {
          finish(outcome);
          return outcome;
        }
        return outcome.then(
          (result) => {
            finish(result);
            return result;
          },
          (error: unknown) => {
            finish(error, true);
            throw error;
          }
        );
      };
    }
  }

  private noteIdle(operation: string): void {
    this.idle.set(operation, (this.idle.get(operation) ?? 0) + 1);
    const elapsedMs = performance.now() - this.idleSince;
    if (elapsedMs < IDLE_SUMMARY_EVERY_MS) return;

    const counts = [...this.idle].map(([name, times]) => `${name} x${times}`).join(", ");
    this.log?.info(`store.ts: in the last ${Math.round(elapsedMs / 1000)}s these ran and found nothing to do - ${counts}`);
    this.idle = new Map();
    this.idleSince = performance.now();
  }

  // --- Intake ------------------------------------------------------------------

  /**
   * Stores a notification. Normally the first channel of its plan starts at
   * once; with `digest` it is held instead, until `releaseDigests` decides
   * whether it goes out alone or as part of a digest.
   */
  enqueue(input: NewNotification): Promise<NotificationDetails> {
    const plan = input.channels?.length ? input.channels : (["email"] satisfies Channel[]);
    const digest = input.digest ?? null;

    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `INSERT INTO notifications (reference, recipient, template, data, group_key, plan, fallback_after_ms, step,
                                    status, digest_key, release_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, -1,
                 CASE WHEN $8::text IS NULL THEN 'pending' ELSE 'held' END, $8,
                 CASE WHEN $8::text IS NULL THEN NULL ELSE now() + $9::interval END)
         RETURNING *`,
        [
          input.reference ?? null,
          input.recipient,
          input.template,
          input.data,
          input.group ?? null,
          JSON.stringify(plan),
          input.fallbackAfterMs ?? null,
          // Buckets are per recipient: nobody's digest contains someone else's news.
          digest ? `${input.recipient.user_id}:${digest.key}` : null,
          ms(digest?.windowMs ?? 0),
        ]
      );
      if (!digest) await this.startNextChannel(client, rows[0]!);
      return (await this.details(client, rows[0]!.id))!;
    });
  }

  // --- Digests -------------------------------------------------------------------

  /**
   * Closes the digest buckets that are due: those whose oldest notification
   * has been held for its full window, and those that have filled up
   * (`maxItems`), whichever comes first.
   *
   * A bucket holding one notification releases it as it is. A bucket holding
   * several becomes one digest: a new notification to the same recipient, with
   * the plan and group of the oldest member and the items of all of them, which
   * then goes through the queue like any other. Its members are marked as
   * merged into it and from then on mirror it (rule 7).
   *
   * A notification that arrives while its bucket is being closed starts a new
   * bucket; a digest never changes after it has been created.
   */
  async releaseDigests(limit: number, maxItems: number): Promise<ReleasedBucket[]> {
    const { rows: due } = await this.pool.query<{ digest_key: string }>(
      `SELECT digest_key
         FROM notifications
        WHERE status = 'held'
        GROUP BY digest_key
       HAVING min(release_at) <= now() OR count(*) >= $2
        ORDER BY min(release_at)
        LIMIT $1`,
      [limit, maxItems]
    );

    const released: ReleasedBucket[] = [];
    // One transaction per bucket: a problem with one should not hold the others back.
    for (const { digest_key: key } of due) {
      const bucket = await transaction(this.pool, (client) => this.releaseBucket(client, key));
      if (bucket) released.push(bucket);
    }
    return released;
  }

  private async releaseBucket(db: Queryable, key: string): Promise<ReleasedBucket | null> {
    // Two instances may find the same bucket due at the same moment. The first takes
    // this lock for the length of its transaction; the second moves on. Advisory locks
    // are per database, not per schema, so the schema is part of what is locked.
    const lock = await db.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended(current_schema() || '/' || $1, 0)) AS locked",
      [key]
    );
    if (!lock.rows[0]!.locked) return null;

    const { rows: held } = await db.query<Notification>(
      "SELECT * FROM notifications WHERE status = 'held' AND digest_key = $1 ORDER BY created_at, id FOR UPDATE",
      [key]
    );
    if (held.length === 0) return null;

    if (held.length === 1) {
      const { rows } = await db.query<Notification>(
        "UPDATE notifications SET status = 'pending', release_at = NULL, updated_at = now() WHERE id = $1 RETURNING *",
        [held[0]!.id]
      );
      await this.startNextChannel(db, rows[0]!);
      return { key, size: 1, digestId: null };
    }

    const oldest = held[0]!;
    const newest = held.at(-1)!;
    const items: DigestItem[] = held.map((member) => ({ template: member.template, data: member.data }));
    const { rows } = await db.query<Notification>(
      `INSERT INTO notifications (recipient, template, data, group_key, plan, fallback_after_ms, step, digest_key)
       VALUES ($1, $2, $3, $4, $5, $6, -1, $7)
       RETURNING *`,
      // The newest member has the freshest addresses; the oldest set the terms.
      [newest.recipient, DIGEST_TEMPLATE, { items }, oldest.group_key, JSON.stringify(oldest.plan), oldest.fallback_after_ms, key]
    );
    const digest = rows[0]!;

    // Members first, so that whatever starting the digest reports reaches them too.
    await db.query(
      "UPDATE notifications SET status = 'pending', merged_into = $1, release_at = NULL, updated_at = now() WHERE id = ANY($2::uuid[])",
      [digest.id, held.map((member) => member.id)]
    );
    await this.startNextChannel(db, digest);
    return { key, size: held.length, digestId: digest.id };
  }

  /** A notification with the deliveries of its current run; null if there is no such notification. */
  find(id: string): Promise<NotificationDetails | null> {
    return this.details(this.pool, id);
  }

  async findDelivery(id: string): Promise<Delivery | null> {
    const { rows } = await this.pool.query<Delivery>("SELECT * FROM deliveries WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  // --- The plan ------------------------------------------------------------------
  //
  // Everything below `enqueue` and above "Sending" runs inside a transaction
  // that already holds the notification row (or has just inserted it).

  /**
   * Starts the next channel in the plan that can actually be tried.
   *
   * Channels the recipient has no address for, and addresses on the suppression
   * list, are recorded as `skipped` / `suppressed` deliveries and passed over at
   * once - there is nothing to wait for. If the plan runs out that way, the
   * notification is concluded.
   */
  private async startNextChannel(db: Queryable, notification: Notification): Promise<void> {
    let step = notification.step;
    let queued = false;

    while (!queued && step + 1 < notification.plan.length) {
      step += 1;
      const channel = notification.plan[step]!;
      const composed = this.compose(notification, channel);

      let status: DeliveryStatus = "queued";
      let note: string | null = null;
      if (!composed) {
        status = "skipped";
        note = `no ${channel} address`;
      } else if (await this.suppressionFor(db, channel, composed.address)) {
        status = "suppressed";
        note = `${channel} address is suppressed`;
      }

      await db.query(
        `INSERT INTO deliveries (notification_id, channel, address, subject, body, run, step, group_key, status, last_error, failed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $9 = 'queued' THEN NULL ELSE now() END)`,
        [notification.id, channel, composed?.address ?? null, composed?.subject ?? null, composed?.body ?? "", notification.run, step, notification.group_key, status, note]
      );
      queued = status === "queued";
    }

    const hasFallback = queued && step + 1 < notification.plan.length && notification.fallback_after_ms !== null;
    await db.query(
      `UPDATE notifications
          SET step = $2,
              escalate_at = CASE WHEN $3 THEN now() + $4::interval END,
              updated_at = now()
        WHERE id = $1`,
      [notification.id, step, hasFallback, ms(notification.fallback_after_ms ?? 0)]
    );

    if (!queued) await this.conclude(db, { ...notification, step });
  }

  /**
   * Decides what a pending notification should do now that one of its
   * deliveries has definitely not delivered: wait for the others, try the next
   * channel, or give up.
   */
  private async conclude(db: Queryable, notification: Notification): Promise<void> {
    const { rows: deliveries } = await db.query<Pick<Delivery, "channel" | "status" | "last_error" | "step">>(
      "SELECT channel, status, last_error, step FROM deliveries WHERE notification_id = $1 AND run = $2 ORDER BY step",
      [notification.id, notification.run]
    );

    // The latest channel is still trying: nothing to decide yet. (Earlier ones
    // that are still in flight do not hold up the next channel - that is what
    // escalation means.)
    const latest = deliveries.find((delivery) => delivery.step === notification.step);
    if (latest && IN_FLIGHT.includes(latest.status)) return;

    if (notification.step + 1 < notification.plan.length) return this.startNextChannel(db, notification);

    // The plan is exhausted. If anything is still out there, wait for it.
    if (deliveries.some((delivery) => IN_FLIGHT.includes(delivery.status))) return;

    const accepted = deliveries.some((delivery) => delivery.status === "unconfirmed");
    const summary = deliveries.map((delivery) => `${delivery.channel}: ${delivery.last_error ?? delivery.status}`).join("; ");
    const { rows } = await db.query<Notification>(
      `UPDATE notifications
          SET status = $2, last_error = $3, escalate_at = NULL,
              failed_at = CASE WHEN $2 = 'failed' THEN now() END, updated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING *`,
      [notification.id, accepted ? "unconfirmed" : "failed", summary]
    );
    if (rows[0]) await this.recordEvent(db, accepted ? "notification.unconfirmed" : "notification.failed", rows[0]);
  }

  /**
   * Brings a notification up to date after one of its deliveries changed.
   * Call it in the same transaction as the change, after the delivery row has
   * been written (rules 4 and 5).
   */
  private async progress(db: Queryable, delivery: Delivery): Promise<void> {
    const { rows } = await db.query<Notification>("SELECT * FROM notifications WHERE id = $1 FOR UPDATE", [delivery.notification_id]);
    const notification = rows[0];
    // Rule 6: a straggler from before a replay changes nothing.
    if (!notification || notification.run !== delivery.run) return;

    switch (delivery.status) {
      case "sent": {
        if (notification.sent_at) return;
        const updated = await db.query<Notification>("UPDATE notifications SET sent_at = $2, updated_at = now() WHERE id = $1 RETURNING *", [
          notification.id,
          delivery.sent_at,
        ]);
        return this.recordEvent(db, "notification.sent", updated.rows[0]!, delivery.channel);
      }

      case "delivered": {
        if (notification.status === "delivered") return;
        const updated = await db.query<Notification>(
          `UPDATE notifications
              SET status = 'delivered', delivered_via = $2, delivered_at = $3, sent_at = COALESCE(sent_at, $4, $3),
                  last_error = NULL, failed_at = NULL, escalate_at = NULL, updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [notification.id, delivery.channel, delivery.delivered_at, delivery.sent_at]
        );
        // Channels that have not gone out yet no longer need to. SKIP LOCKED (rule 5):
        // one that a worker is claiming this instant will be sent, which is harmless.
        await db.query(
          `UPDATE deliveries
              SET status = 'cancelled', last_error = 'delivered by ' || $3, failed_at = now(), updated_at = now()
            WHERE id IN (SELECT id FROM deliveries WHERE notification_id = $1 AND run = $2 AND status = 'queued' FOR UPDATE SKIP LOCKED)`,
          [notification.id, notification.run, delivery.channel]
        );
        return this.recordEvent(db, "notification.delivered", updated.rows[0]!, delivery.channel);
      }

      case "bounced":
      case "failed":
      case "unconfirmed":
      case "suppressed":
      case "skipped":
        if (notification.status === "pending") await this.conclude(db, notification);
        return;

      default:
        return;
    }
  }

  /**
   * Starts the next channel for notifications whose current one has had its
   * time (`escalate_at`) without anything being delivered. The earlier channel
   * is left running: whichever arrives first wins. Returns what was escalated.
   */
  async escalateDue(limit: number): Promise<Array<{ id: string; from: Channel; to: Channel | null }>> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `SELECT * FROM notifications
          WHERE status = 'pending' AND escalate_at <= now()
          ORDER BY escalate_at
          LIMIT $1
            FOR UPDATE SKIP LOCKED`,
        [limit]
      );

      const escalated = [];
      for (const notification of rows) {
        await this.startNextChannel(client, notification);
        const after = await client.query<{ step: number }>("SELECT step FROM notifications WHERE id = $1", [notification.id]);
        escalated.push({ id: notification.id, from: notification.plan[notification.step]!, to: notification.plan[after.rows[0]!.step] ?? null });
      }
      return escalated;
    });
  }

  // --- Sending -------------------------------------------------------------------

  /** Per channel: how many deliveries are due to be sent right now, counting no further than `limit`. */
  async dueCounts(limit: number): Promise<Record<Channel, number>> {
    const { rows } = await this.pool.query<{ channel: Channel; due: string }>(
      `SELECT c.channel, (SELECT count(*) FROM (
                SELECT 1 FROM deliveries d
                 WHERE d.channel = c.channel AND d.status = 'queued' AND d.next_attempt_at <= now()
                 LIMIT $2) AS capped) AS due
         FROM unnest($1::text[]) AS c(channel)`,
      [[...CHANNELS], limit]
    );
    const counts = Object.fromEntries(CHANNELS.map((channel) => [channel, 0])) as Record<Channel, number>;
    for (const row of rows) counts[row.channel] = Number(row.due);
    return counts;
  }

  /**
   * Hands up to `limit` due deliveries on `channel` to `workerId` and starts
   * their lease. Claiming counts as an attempt.
   *
   * FAIRNESS. Deliveries are not taken oldest-first across the board. They are
   * ranked within their group - the oldest of each group is rank 1, the next
   * rank 2, and so on - and taken by rank. So every group with something due
   * gets one out before any group gets a second, and a group with a backlog of
   * hundreds cannot make a group with a single message wait behind it. Within
   * a rank, the longest-waiting goes first.
   *
   * Postgres does not allow FOR UPDATE together with a window function, so the
   * ranking and the locking are separate steps: rank the candidates into a
   * shortlist, then lock rows from it in rank order with SKIP LOCKED.
   */
  async claim(workerId: string, channel: Channel, limit: number, leaseMs: number): Promise<Delivery[]> {
    if (limit <= 0) return [];

    const { rows } = await this.pool.query<Delivery>(
      `WITH due_groups AS (
         SELECT DISTINCT group_key
           FROM deliveries
          WHERE channel = $2 AND status = 'queued' AND next_attempt_at <= now()
       ), ranked AS (
         SELECT d.id, d.rank, d.next_attempt_at, d.created_at
           FROM due_groups g
          CROSS JOIN LATERAL (
                  SELECT id, next_attempt_at, created_at,
                         row_number() OVER (ORDER BY next_attempt_at, created_at) AS rank
                    FROM deliveries
                   WHERE channel = $2 AND status = 'queued' AND next_attempt_at <= now()
                     AND group_key IS NOT DISTINCT FROM g.group_key
                   ORDER BY next_attempt_at, created_at
                   LIMIT $4
                ) d
       ), shortlist AS (
         SELECT id, rank, next_attempt_at, created_at
           FROM ranked
          ORDER BY rank, next_attempt_at, created_at
          LIMIT $4 * 3
       ), chosen AS (
         -- Lock in rank order, passing over rows another worker has just locked, until
         -- we hold as many as asked for. The shortlist is three times that long so that a few
         -- workers claiming at the same moment each still find enough.
         SELECT d.id, s.rank, s.next_attempt_at AS due_at
           FROM deliveries d
           JOIN shortlist s ON s.id = d.id
          WHERE d.status = 'queued'
          ORDER BY s.rank, s.next_attempt_at, s.created_at
          LIMIT $4
            FOR UPDATE OF d SKIP LOCKED
       ), claimed AS (
         UPDATE deliveries d
            SET status = 'sending',
                attempts = attempts + 1,
                attempted_at = now(),
                locked_by = $1,
                locked_until = now() + $3::interval,
                updated_at = now()
           FROM chosen c
          WHERE d.id = c.id
        RETURNING d.*, c.rank, c.due_at
       )
       SELECT * FROM claimed ORDER BY rank, due_at, created_at`,
      [workerId, channel, ms(leaseMs), limit]
    );
    // `rank` and `due_at` were only there to order the result.
    return rows.map(({ rank: _rank, due_at: _dueAt, ...delivery }: Delivery & { rank?: unknown; due_at?: unknown }) => delivery);
  }

  /**
   * The provider accepted the message. Delivery is still to come; if no receipt
   * has arrived after `receiptTimeoutMs`, a worker will go and ask.
   */
  markSent(id: string, workerId: string, providerMessageId: string, receiptTimeoutMs: number): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Delivery>(
        `UPDATE deliveries
            SET status = 'sent', sent_at = now(), provider_message_id = $3, last_error = NULL,
                verify_at = now() + $4::interval,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')
          RETURNING *`,
        [id, workerId, providerMessageId, ms(receiptTimeoutMs)]
      );
      if (!rows[0]) return false;

      await this.progress(client, rows[0]);
      return true;
    });
  }

  /**
   * Nothing was sent; try again after `delayMs`. With `refundAttempt`, the try
   * does not count against the delivery (it was turned away for our sending
   * rate, not for anything about this message).
   */
  async retryLater(id: string, workerId: string, error: string, delayMs: number, options: { refundAttempt?: boolean } = {}): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
          SET status = 'queued', next_attempt_at = now() + $4::interval, last_error = $3,
              attempts = attempts - $5::int, verify_at = NULL,
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')`,
      [id, workerId, error, ms(delayMs), options.refundAttempt ? 1 : 0]
    );
    return rowCount === 1;
  }

  /**
   * Nothing was sent on this channel and nothing will be: out of attempts, or
   * the provider will never take it. With `suppress`, the address goes on the
   * suppression list - the provider has told us it is no good.
   */
  markFailed(id: string, workerId: string, error: string, options: { suppress?: boolean } = {}): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Delivery>(
        `UPDATE deliveries
            SET status = 'failed', failed_at = now(), last_error = $3, verify_at = NULL,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status IN ('sending', 'verifying')
          RETURNING *`,
        [id, workerId, error]
      );
      if (!rows[0]) return false;

      if (options.suppress) await this.suppress(client, rows[0], "rejected", error);
      await this.progress(client, rows[0]);
      return true;
    });
  }

  /**
   * We cannot tell whether the provider accepted the message. Park it until
   * `verifyInMs` from now, when the provider's search can be trusted to show it.
   */
  async markUnknown(id: string, workerId: string, error: string, verifyInMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
          SET status = 'verifying', verify_at = now() + $4::interval, last_error = $3,
              locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status = 'sending'`,
      [id, workerId, error, ms(verifyInMs)]
    );
    return rowCount === 1;
  }

  /**
   * A claimed delivery whose address has been suppressed since it was queued
   * (another notification bounced off the same address in the meantime) is
   * closed without being sent. Returns true if that happened.
   */
  suppressIfListed(id: string, workerId: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Delivery>(
        `UPDATE deliveries d
            SET status = 'suppressed', failed_at = now(), last_error = d.channel || ' address is suppressed',
                attempts = GREATEST(attempts - 1, 0),
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE d.id = $1 AND d.locked_by = $2 AND d.status = 'sending'
            AND EXISTS (SELECT 1 FROM suppressions s WHERE s.channel = d.channel AND s.address = d.address)
          RETURNING d.*`,
        [id, workerId]
      );
      if (!rows[0]) return false;

      await this.progress(client, rows[0]);
      return true;
    });
  }

  // --- Verifying -----------------------------------------------------------------

  /**
   * Hands `workerId` up to `limit` deliveries whose fate has to be looked up:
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
       UPDATE deliveries
          SET status = CASE WHEN status = 'sending' THEN 'verifying' ELSE status END,
              -- A row taken over from a dead sender has no verify_at yet. Give it one, so that
              -- if this verifier dies too, the row is still due once the new lease runs out.
              verify_at = COALESCE(verify_at, now()),
              locked_by = $1,
              locked_until = now() + $2::interval,
              updated_at = now()
        WHERE id IN (
                SELECT id
                  FROM deliveries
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

  /** Not settled yet: look again in `delayMs`. */
  async verifyLater(id: string, workerId: string, delayMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
          SET verify_at = now() + $3::interval, locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND locked_by = $2 AND status IN ('verifying', 'sent')`,
      [id, workerId, ms(delayMs)]
    );
    return rowCount === 1;
  }

  /**
   * The provider accepted this message a long time ago and still cannot say
   * what became of it. Stop asking. It stays open to a late receipt (rule 3
   * makes an exception for `unconfirmed`), but the notification moves on.
   */
  stopWaiting(id: string, workerId: string, note: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Delivery>(
        `UPDATE deliveries
            SET status = 'unconfirmed', verify_at = NULL, last_error = $3,
                locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1 AND locked_by = $2 AND status = 'sent'
          RETURNING *`,
        [id, workerId, note]
      );
      if (!rows[0]) return false;

      await this.progress(client, rows[0]);
      return true;
    });
  }

  /**
   * Records what the provider says finally happened to a message. Used for
   * receipts and for lookups alike; neither needs a lease, because the fact is
   * true whoever holds the row.
   *
   * The message is matched by the provider's id, or by our delivery id echoed
   * back as `reference` - which is what makes a receipt usable even when it
   * beats the send's own answer home, or follows a send we never heard back
   * from. A hard bounce puts the address on the suppression list; a soft one
   * (mailbox full, phone switched off) only fails this delivery.
   */
  applyOutcome(outcome: ProviderOutcome): Promise<OutcomeResult> {
    const reference = outcome.reference && UUID.test(outcome.reference) ? outcome.reference : null;

    return transaction(this.pool, async (client) => {
      const { rows: found } = await client.query<Delivery>(
        "SELECT * FROM deliveries WHERE provider_message_id = $1 OR id = $2::uuid ORDER BY (provider_message_id = $1) DESC NULLS LAST LIMIT 1 FOR UPDATE",
        [outcome.providerMessageId, reference]
      );
      const delivery = found[0];
      if (!delivery) return "unknown_message";
      if (SETTLED.includes(delivery.status)) return "already_final";

      const at = outcome.occurredAt ?? new Date();
      const { rows } = await client.query<Delivery>(
        `UPDATE deliveries
            SET status = $2,
                provider_message_id = COALESCE(provider_message_id, $3),
                sent_at = COALESCE(sent_at, $4),
                delivered_at = CASE WHEN $2 = 'delivered' THEN $4::timestamptz END,
                bounced_at = CASE WHEN $2 = 'bounced' THEN $4::timestamptz END,
                last_error = CASE WHEN $2 = 'bounced' THEN $5 END,
                verify_at = NULL, locked_by = NULL, locked_until = NULL, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [delivery.id, outcome.status, outcome.providerMessageId, at, outcome.reason ?? "bounced"]
      );
      const settled = rows[0]!;

      if (settled.status === "bounced" && outcome.hard) await this.suppress(client, settled, "bounce", settled.last_error ?? "bounced");
      // A delivery we never recorded as sent was sent all the same: tell the notification so first.
      if (!delivery.sent_at) await this.progress(client, { ...settled, status: "sent" });
      await this.progress(client, settled);
      return "applied";
    });
  }

  // --- Suppression list ------------------------------------------------------------

  /** The suppression covering this address on this channel, if there is one. */
  private async suppressionFor(db: Queryable, channel: Channel, address: string): Promise<Suppression | null> {
    const { rows } = await db.query<Suppression>("SELECT * FROM suppressions WHERE channel = $1 AND address = $2", [
      channel,
      normalizeAddress(channel, address),
    ]);
    return rows[0] ?? null;
  }

  private async suppress(db: Queryable, delivery: Delivery, source: string, reason: string): Promise<void> {
    if (!delivery.address) return;
    await db.query(
      `INSERT INTO suppressions (channel, address, reason, source, delivery_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (channel, address) DO NOTHING`,
      [delivery.channel, normalizeAddress(delivery.channel, delivery.address), reason, source, delivery.id]
    );
  }

  /** Adds an address by hand. Returns false if it was already listed (the existing entry is kept). */
  async addSuppression(channel: Channel, address: string, reason: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO suppressions (channel, address, reason, source) VALUES ($1, $2, $3, 'manual')
       ON CONFLICT (channel, address) DO NOTHING`,
      [channel, normalizeAddress(channel, address), reason]
    );
    return rowCount === 1;
  }

  /** Takes an address off the list, e.g. once the user has fixed it. Returns false if it was not listed. */
  async removeSuppression(channel: Channel, address: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("DELETE FROM suppressions WHERE channel = $1 AND address = $2", [
      channel,
      normalizeAddress(channel, address),
    ]);
    return rowCount === 1;
  }

  async listSuppressions(options: { channel?: Channel; limit?: number } = {}): Promise<Suppression[]> {
    const { rows } = await this.pool.query<Suppression>(
      `SELECT * FROM suppressions
        WHERE ($1::text IS NULL OR channel = $1)
        ORDER BY created_at DESC, address
        LIMIT $2`,
      [options.channel ?? null, options.limit ?? 100]
    );
    return rows;
  }

  // --- Dead letters ----------------------------------------------------------------

  /**
   * Notifications no channel could deliver, most recently failed first.
   * Page through with `before`: the `failed_at` and `id` of the last one seen.
   *
   * A failed digest is listed once, as the digest - not once per member. It is
   * the thing that can be replayed.
   */
  async listDeadLetters(options: { limit?: number; before?: { failedAt: Date; id: string }; template?: string } = {}): Promise<NotificationDetails[]> {
    const { rows } = await this.pool.query<Notification>(
      `SELECT * FROM notifications
        WHERE status = 'failed' AND merged_into IS NULL
          AND ($2::timestamptz IS NULL OR (failed_at, id) < ($2::timestamptz, $3::uuid))
          AND ($4::text IS NULL OR template = $4)
        ORDER BY failed_at DESC, id DESC
        LIMIT $1`,
      [options.limit ?? 50, options.before?.failedAt ?? null, options.before?.id ?? null, options.template ?? null]
    );
    return this.withDeliveries(this.pool, rows);
  }

  /**
   * Gives a dead letter another go: a new run of its whole plan, from the first
   * channel. Addresses that are still suppressed will be passed over again.
   * Returns null if the notification is not a dead letter (any more).
   */
  replay(id: string): Promise<NotificationDetails | null> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<Notification>(
        `UPDATE notifications
            SET status = 'pending', run = run + 1, step = -1, last_error = NULL, failed_at = NULL,
                sent_at = NULL, escalate_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'failed' AND merged_into IS NULL
          RETURNING *`,
        [id]
      );
      if (!rows[0]) return null;

      // Replaying a digest puts its members back in play with it (rule 7).
      await client.query(
        `UPDATE notifications
            SET status = 'pending', last_error = NULL, failed_at = NULL, sent_at = NULL, updated_at = now()
          WHERE merged_into = $1`,
        [id]
      );
      await this.startNextChannel(client, rows[0]);
      return this.details(client, id);
    });
  }

  /** Replays up to `limit` dead letters, oldest failure first, optionally of one template. Returns their ids. */
  async replayMany(options: { limit: number; template?: string }): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM notifications
        WHERE status = 'failed' AND merged_into IS NULL AND ($2::text IS NULL OR template = $2)
        ORDER BY failed_at, id
        LIMIT $1`,
      [options.limit, options.template ?? null]
    );

    const replayed: string[] = [];
    // One transaction each: a problem with one dead letter should not undo the others.
    for (const { id } of rows) {
      if (await this.replay(id)) replayed.push(id);
    }
    return replayed;
  }

  // --- Housekeeping ----------------------------------------------------------------

  /**
   * Asks to run the maintenance task `name`, which should happen at most once
   * per `intervalMs` across all instances. True means: you run it, now.
   */
  async claimMaintenance(name: string, intervalMs: number): Promise<boolean> {
    await this.pool.query("INSERT INTO maintenance_tasks (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [name]);
    const { rowCount } = await this.pool.query(
      "UPDATE maintenance_tasks SET last_run_at = now() WHERE name = $1 AND last_run_at <= now() - $2::interval",
      [name, ms(intervalMs)]
    );
    return rowCount === 1;
  }

  async recordMaintenance(name: string, result: unknown): Promise<void> {
    await this.pool.query("UPDATE maintenance_tasks SET last_result = $2 WHERE name = $1", [name, JSON.stringify(result)]);
  }

  /**
   * Deletes what nobody will look at again: notifications that finished more
   * than `retentionMs` ago (their deliveries and events go with them), and
   * webhook events that were delivered or abandoned that long ago.
   *
   * Dead letters are kept three times as long - they are there to be acted on.
   * Works in batches so that it never holds many row locks at once; `maxBatches`
   * bounds one call, and the next run carries on.
   */
  async purge(retentionMs: number, options: { batchSize?: number; maxBatches?: number } = {}): Promise<PurgeResult> {
    const batchSize = options.batchSize ?? 500;
    const maxBatches = options.maxBatches ?? 20;
    const result: PurgeResult = { notifications: 0, webhook_events: 0 };

    for (let batch = 0; batch < maxBatches; batch += 1) {
      const { rowCount } = await this.pool.query(
        `DELETE FROM notifications
          WHERE id IN (
                  SELECT n.id
                    FROM notifications n
                   WHERE ((n.status IN ('delivered', 'unconfirmed') AND n.updated_at < now() - $1::interval)
                       OR (n.status = 'failed' AND n.updated_at < now() - $1::interval * 3))
                     -- Never take away an event the caller has not been told about yet.
                     AND NOT EXISTS (SELECT 1 FROM webhook_events e
                                      WHERE e.notification_id = n.id AND e.delivered_at IS NULL AND e.abandoned_at IS NULL)
                   ORDER BY n.updated_at
                   LIMIT $2
                     FOR UPDATE OF n SKIP LOCKED
                )`,
        [ms(retentionMs), batchSize]
      );
      result.notifications += rowCount ?? 0;
      if ((rowCount ?? 0) < batchSize) break;
    }

    for (let batch = 0; batch < maxBatches; batch += 1) {
      const { rowCount } = await this.pool.query(
        `DELETE FROM webhook_events
          WHERE id IN (
                  SELECT id FROM webhook_events
                   WHERE (delivered_at IS NOT NULL OR abandoned_at IS NOT NULL) AND created_at < now() - $1::interval
                   ORDER BY created_at
                   LIMIT $2
                     FOR UPDATE SKIP LOCKED
                )`,
        [ms(retentionMs), batchSize]
      );
      result.webhook_events += rowCount ?? 0;
      if ((rowCount ?? 0) < batchSize) break;
    }

    return result;
  }

  // --- Webhook outbox --------------------------------------------------------------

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

  /**
   * Writes the webhook event for a change the caller cares about, in the
   * transaction that made the change. `channel` says which channel caused it.
   */
  private async recordEvent(db: Queryable, type: string, notification: Notification, channel?: Channel): Promise<void> {
    const [details] = await this.withDeliveries(db, [notification]);
    if (notification.template !== DIGEST_TEMPLATE) return this.insertEvent(db, type, details!, channel);

    // Rule 7. The caller never asked for a digest and has no record of one: it asked
    // for the members. Bring each up to date with the digest and report on each.
    const { rows: members } = await db.query<Notification>(
      `UPDATE notifications
          SET status = $2, delivered_via = $3, last_error = $4, sent_at = $5, delivered_at = $6, failed_at = $7, updated_at = now()
        WHERE merged_into = $1
        RETURNING *`,
      [notification.id, notification.status, notification.delivered_via, notification.last_error, notification.sent_at, notification.delivered_at, notification.failed_at]
    );
    for (const member of members) await this.insertEvent(db, type, { ...member, deliveries: details!.deliveries }, channel);
  }

  private async insertEvent(db: Queryable, type: string, notification: NotificationDetails, channel?: Channel): Promise<void> {
    await db.query("INSERT INTO webhook_events (notification_id, type, payload) VALUES ($1, $2, $3)", [
      notification.id,
      type,
      { type, occurred_at: happenedAt(type, notification).toISOString(), channel: channel ?? null, notification: summarize(notification) },
    ]);
  }

  // --- Introspection ---------------------------------------------------------------

  async stats(): Promise<QueueStats> {
    const [notifications, deliveries, due, counts, tasks] = await Promise.all([
      this.pool.query<{ status: NotificationStatus | "digests"; total: string }>(
        `SELECT status, count(*) AS total FROM notifications WHERE template <> $1 GROUP BY status
         UNION ALL
         SELECT 'digests', count(*) FROM notifications WHERE template = $1`,
        [DIGEST_TEMPLATE]
      ),
      this.pool.query<{ channel: Channel; status: DeliveryStatus; total: string }>(
        "SELECT channel, status, count(*) AS total FROM deliveries GROUP BY channel, status"
      ),
      this.pool.query<{ channel: Channel; due: string; oldest: string }>(
        `SELECT channel, count(*) AS due, COALESCE(EXTRACT(EPOCH FROM now() - min(next_attempt_at)), 0) AS oldest
           FROM deliveries WHERE status = 'queued' AND next_attempt_at <= now() GROUP BY channel`
      ),
      this.pool.query<{ suppressions: string; pending: string; abandoned: string }>(
        `SELECT (SELECT count(*) FROM suppressions) AS suppressions,
                (SELECT count(*) FROM webhook_events WHERE delivered_at IS NULL AND abandoned_at IS NULL) AS pending,
                (SELECT count(*) FROM webhook_events WHERE abandoned_at IS NOT NULL) AS abandoned`
      ),
      this.pool.query<{ name: string; last_run_at: Date | null; last_result: unknown }>(
        "SELECT name, NULLIF(last_run_at, '-infinity') AS last_run_at, last_result FROM maintenance_tasks"
      ),
    ]);

    const stats: QueueStats = {
      notifications: { held: 0, pending: 0, delivered: 0, unconfirmed: 0, failed: 0 },
      digests: 0,
      channels: Object.fromEntries(CHANNELS.map((channel) => [channel, { due: 0, oldest_due_seconds: 0 }])) as QueueStats["channels"],
      suppressions: Number(counts.rows[0]!.suppressions),
      webhooks_pending: Number(counts.rows[0]!.pending),
      webhooks_abandoned: Number(counts.rows[0]!.abandoned),
      maintenance: {},
    };
    for (const row of notifications.rows) {
      if (row.status === "digests") stats.digests = Number(row.total);
      else stats.notifications[row.status] = Number(row.total);
    }
    for (const row of deliveries.rows) stats.channels[row.channel][row.status] = Number(row.total);
    for (const row of due.rows) Object.assign(stats.channels[row.channel], { due: Number(row.due), oldest_due_seconds: Math.round(Number(row.oldest)) });
    for (const row of tasks.rows) stats.maintenance[row.name] = { last_run_at: row.last_run_at?.toISOString() ?? null, last_result: row.last_result };
    return stats;
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  private async details(db: Queryable, id: string): Promise<NotificationDetails | null> {
    const { rows } = await db.query<Notification>("SELECT * FROM notifications WHERE id = $1", [id]);
    if (!rows[0]) return null;

    const [details] = await this.withDeliveries(db, rows);
    return details!;
  }

  /**
   * Attaches to each notification the deliveries of its current run - or, for
   * a member of a digest, those of the digest, since that is what carries it.
   */
  private async withDeliveries(db: Queryable, notifications: Notification[]): Promise<NotificationDetails[]> {
    if (notifications.length === 0) return [];

    const carrier = (notification: Notification) => notification.merged_into ?? notification.id;
    const { rows } = await db.query<Delivery>(
      `SELECT d.*
         FROM deliveries d
         JOIN notifications n ON n.id = d.notification_id AND n.run = d.run
        WHERE d.notification_id = ANY($1::uuid[])
        ORDER BY d.step, d.created_at`,
      [[...new Set(notifications.map(carrier))]]
    );
    return notifications.map((notification) => ({
      ...notification,
      deliveries: rows.filter((delivery) => delivery.notification_id === carrier(notification)),
    }));
  }
}

/** When the thing an event reports actually happened - not when we got round to writing it down. */
function happenedAt(type: string, notification: Notification): Date {
  const at = {
    "notification.sent": notification.sent_at,
    "notification.delivered": notification.delivered_at,
    "notification.failed": notification.failed_at,
  }[type];
  return at ?? notification.updated_at;
}

// --- Helpers for tracing -----------------------------------------------------------

/**
 * "Found nothing": an empty list, zero, false, null, or an object whose values are all of those.
 * An operation that returns nothing at all (`undefined`) did its work; that is logged as "done".
 */
function cameBackEmpty(result: unknown): boolean {
  if (result === null || result === false || result === 0) return true;
  if (Array.isArray(result)) return result.length === 0;
  if (typeof result === "object" && !(result instanceof Date)) {
    const values = Object.values(result);
    return values.length > 0 && values.every((value) => value === 0 || value === null || value === false);
  }
  return false;
}

/** Arguments, short enough for one line: ids, names and numbers in full, anything bulky by its shape. */
function describeArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") return JSON.stringify(arg.length > 40 ? `${arg.slice(0, 37)}...` : arg);
      if (typeof arg === "number" || typeof arg === "boolean" || arg === null || arg === undefined) return String(arg);
      if (typeof arg === "function") return "fn";
      if (Array.isArray(arg)) return `[${arg.length} item(s)]`;
      const record = arg as Record<string, unknown>;
      // A notification or delivery passed between internal steps: its kind and the start of its id.
      if (typeof record.id === "string" && typeof record.status === "string") return `${record.status} ${record.id.slice(0, 8)}`;
      const keys = Object.keys(record);
      // Anything else with many fields is a database client or the like.
      return keys.length <= 6 ? `{${keys.join(", ")}}` : "{...}";
    })
    .join(", ");
}

function describeResult(result: unknown): string {
  if (result === undefined) return "done";
  if (Array.isArray(result)) return `${result.length} row(s)`;
  if (typeof result === "object" && result !== null) {
    const record = result as Record<string, unknown>;
    if (typeof record.id === "string" && typeof record.status === "string") return `${record.status} ${record.id.slice(0, 8)}`;
    return JSON.stringify(result).slice(0, 80);
  }
  return String(result);
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** What callers get to see of a notification: how it went on each channel, not its contents. */
export function summarize(notification: NotificationDetails) {
  return {
    id: notification.id,
    reference: notification.reference,
    template: notification.template,
    group: notification.group_key,
    status: notification.status,
    // While held: when its digest window closes. Afterwards: the digest it went out in, if any.
    held_until: notification.status === "held" ? iso(notification.release_at) : null,
    digest_id: notification.merged_into,
    delivered_via: notification.delivered_via,
    channels: notification.plan,
    run: notification.run,
    last_error: notification.last_error,
    created_at: iso(notification.created_at),
    sent_at: iso(notification.sent_at),
    delivered_at: iso(notification.delivered_at),
    failed_at: iso(notification.failed_at),
    deliveries: notification.deliveries.map((delivery) => ({
      id: delivery.id,
      channel: delivery.channel,
      status: delivery.status,
      attempts: delivery.attempts,
      last_error: delivery.last_error,
      sent_at: iso(delivery.sent_at),
      delivered_at: iso(delivery.delivered_at),
      bounced_at: iso(delivery.bounced_at),
    })),
  };
}
