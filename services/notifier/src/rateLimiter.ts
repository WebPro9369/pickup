import type pg from "pg";
import { transaction } from "./db.ts";

export interface Grant {
  /** How many sends may start now; between 0 and what was asked for. */
  granted: number;
  /** If fewer were granted than asked for: how long until asking again is worthwhile. */
  retryInMs: number;
}

/** A change to the shared rate, proposed by whoever is asked to decide. */
export interface RateDecision {
  /** The new rate, in sends per second. Clamped to the ceiling. */
  rate: number;
  /** One line for the log and for /stats: why. */
  reason: string;
}

export interface RateChange extends RateDecision {
  previous: number;
}

export interface RateState {
  /** Sends per second right now. */
  rate: number;
  /** The most it may ever be: the configured rate. */
  ceiling: number;
  adjustedAt: Date | null;
  adjustedBy: string | null;
  adjustment: string | null;
}

/**
 * A token bucket that lives in Postgres, so that every notifier instance draws
 * from the same allowance.
 *
 * The bucket holds up to `burst` tokens and refills at its current rate. Each
 * send costs one. Workers ask for as many tokens as they have free slots
 * *before* claiming work, claim exactly that many deliveries, and give back
 * whatever they could not use - so nothing sits claimed-but-waiting, and the
 * cost is one round trip per batch rather than per message.
 *
 * The rate is not fixed. It starts at the configured `perSecond`, which is also
 * its ceiling, and `adjust` / `slowStart` move it below that and back. Whatever
 * moves it, it is one number in one row, so all instances speed up and slow
 * down together.
 *
 * All arithmetic uses the database clock, in one statement, under the row lock.
 */
export class SharedRateLimiter {
  private readonly pool: pg.Pool;
  private readonly name: string;
  /** The configured rate: where the bucket starts, and the most it may ever be. */
  readonly ceiling: number;
  private readonly burst: number;
  private ready: Promise<unknown> | null = null;

  constructor(pool: pg.Pool, name: string, options: { perSecond: number; burst: number }) {
    this.pool = pool;
    this.name = name;
    this.ceiling = options.perSecond;
    this.burst = Math.max(options.burst, 1);
  }

  async acquire(wanted: number): Promise<Grant> {
    if (wanted <= 0) return { granted: 0, retryInMs: 0 };
    await this.ensureBucket();

    const { rows } = await this.pool.query<{ granted: number; available: number; blocked_ms: number; rate: number }>(
      `WITH bucket AS (
         SELECT name,
                LEAST(COALESCE(rate, $2::float8), $2::float8) AS rate,
                GREATEST(EXTRACT(EPOCH FROM (blocked_until - clock_timestamp())) * 1000, 0)::float8 AS blocked_ms,
                tokens, refilled_at
           FROM rate_limits
          WHERE name = $1
            FOR UPDATE
       ), level AS (
         SELECT name, rate, blocked_ms,
                LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - refilled_at)) * rate) AS available
           FROM bucket
       ), decision AS (
         SELECT name, rate, available, blocked_ms,
                CASE WHEN blocked_ms > 0 THEN 0 ELSE LEAST($4::int, FLOOR(GREATEST(available, 0))::int) END AS granted
           FROM level
       ), taken AS (
         -- Only a grant changes the bucket. A refusal leaves the row as it is, which
         -- keeps "tokens as of refilled_at" exact and never moves a block's end.
         UPDATE rate_limits r
            SET tokens = d.available - d.granted, refilled_at = clock_timestamp()
           FROM decision d
          WHERE r.name = d.name AND d.granted > 0
       )
       SELECT granted, available, blocked_ms, rate FROM decision`,
      [this.name, this.ceiling, this.burst, wanted]
    );
    const { granted, available, blocked_ms: blockedMs, rate } = rows[0]!;

    if (granted >= wanted) return { granted, retryInMs: 0 };
    // Wait out a block, or until the next whole token has trickled in.
    const untilNextToken = ((1 - (available - granted)) / rate) * 1000;
    return { granted, retryInMs: Math.ceil(blockedMs > 0 ? blockedMs : untilNextToken) };
  }

  /** Returns tokens that were acquired but not used. */
  async refund(count: number): Promise<void> {
    if (count <= 0) return;
    await this.pool.query("UPDATE rate_limits SET tokens = LEAST($2::float8, tokens + $3) WHERE name = $1", [this.name, this.burst, count]);
  }

  /**
   * The provider answered "too many requests": our idea of its limit is wrong,
   * or we are not its only caller. Everyone stops for `ms` and starts from empty.
   * (This is the immediate reaction. Lowering the rate so that it does not
   * happen again is `adjust`'s job.)
   */
  async penalize(ms: number): Promise<void> {
    await this.ensureBucket();
    await this.pool.query(
      // The bucket is empty when the block ends, and refilling starts then, not now:
      // dating `refilled_at` in the future makes the usual formula yield nothing until
      // then. Several penalties overlap rather than add up - the latest end wins.
      `UPDATE rate_limits
          SET blocked_until = GREATEST(COALESCE(blocked_until, clock_timestamp()), clock_timestamp() + $2::interval),
              refilled_at   = GREATEST(COALESCE(blocked_until, clock_timestamp()), clock_timestamp() + $2::interval),
              tokens = 0
        WHERE name = $1`,
      [this.name, `${Math.max(Math.round(ms), 0)} milliseconds`]
    );
  }

  /**
   * Gives `decide` the chance to change the shared rate - at most once per
   * `intervalMs` across all instances. `decide` is shown the current rate and
   * returns the new one with a reason, or null to leave it alone.
   *
   * Returns the change that was made; null if it was not this caller's turn
   * (another instance adjusted within the interval, or is adjusting right now)
   * or if `decide` declined.
   */
  async adjust(intervalMs: number, by: string, decide: (current: number) => RateDecision | null): Promise<RateChange | null> {
    await this.ensureBucket();

    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ rate: number }>(
        `SELECT LEAST(COALESCE(rate, $2::float8), $2::float8) AS rate
           FROM rate_limits
          WHERE name = $1 AND adjusted_at <= clock_timestamp() - $3::interval
            FOR UPDATE SKIP LOCKED`,
        [this.name, this.ceiling, `${Math.max(Math.round(intervalMs), 0)} milliseconds`]
      );
      if (!rows[0]) return null;

      const previous = rows[0].rate;
      const decision = decide(previous);
      if (!decision) return null;

      const rate = Math.min(Math.max(decision.rate, 0.001), this.ceiling);
      if (Math.abs(rate - previous) < 0.001) return null;

      await this.changeRate(client, rate, by, decision.reason);
      return { previous, rate, reason: decision.reason };
    });
  }

  /**
   * Drops the rate to `fraction` of the ceiling, if it is above that, so that a
   * provider which has just come back is not met at full speed. `adjust` then
   * brings it back up as things prove healthy.
   */
  async slowStart(fraction: number, by: string, reason: string): Promise<RateChange | null> {
    await this.ensureBucket();

    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ rate: number }>(
        "SELECT LEAST(COALESCE(rate, $2::float8), $2::float8) AS rate FROM rate_limits WHERE name = $1 FOR UPDATE",
        [this.name, this.ceiling]
      );
      const previous = rows[0]!.rate;
      const rate = this.ceiling * fraction;
      if (rate >= previous) return null;

      await this.changeRate(client, rate, by, reason);
      return { previous, rate, reason };
    });
  }

  /** The current rate and what last changed it. For /stats. */
  async state(): Promise<RateState> {
    await this.ensureBucket();
    const { rows } = await this.pool.query<{ rate: number; adjusted_at: Date | null; adjusted_by: string | null; adjustment: string | null }>(
      `SELECT LEAST(COALESCE(rate, $2::float8), $2::float8) AS rate,
              NULLIF(adjusted_at, '-infinity') AS adjusted_at, adjusted_by, adjustment
         FROM rate_limits WHERE name = $1`,
      [this.name, this.ceiling]
    );
    const row = rows[0]!;
    return { rate: row.rate, ceiling: this.ceiling, adjustedAt: row.adjusted_at, adjustedBy: row.adjusted_by, adjustment: row.adjustment };
  }

  /** Whole tokens available right now (0 while blocked). For /stats. */
  async available(): Promise<number> {
    await this.ensureBucket();
    const { rows } = await this.pool.query<{ available: number }>(
      `SELECT CASE WHEN blocked_until > clock_timestamp() THEN 0
                   ELSE FLOOR(GREATEST(LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - refilled_at))
                                                                  * LEAST(COALESCE(rate, $2::float8), $2::float8)), 0))
              END::int AS available
         FROM rate_limits WHERE name = $1`,
      [this.name, this.ceiling, this.burst]
    );
    return rows[0]?.available ?? 0;
  }

  /**
   * Writes a new rate. Tokens earned so far are settled at the OLD rate first:
   * the level is "tokens as of refilled_at", and changing the rate without
   * moving that moment would re-price time that has already passed.
   */
  private async changeRate(db: Pick<pg.PoolClient, "query">, rate: number, by: string, reason: string): Promise<void> {
    await db.query(
      `UPDATE rate_limits
          SET tokens = CASE WHEN refilled_at <= clock_timestamp()
                            THEN LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - refilled_at))
                                                            * LEAST(COALESCE(rate, $2::float8), $2::float8))
                            ELSE tokens END,
              -- A bucket blocked by a penalty has its refill dated in the future; leave that be.
              refilled_at = GREATEST(refilled_at, clock_timestamp()),
              rate = $4, adjusted_at = clock_timestamp(), adjusted_by = $5, adjustment = $6
        WHERE name = $1`,
      [this.name, this.ceiling, this.burst, rate, by, reason]
    );
  }

  /** Creates the bucket, full, the first time anyone uses it. */
  private ensureBucket(): Promise<unknown> {
    this.ready ??= this.pool
      .query("INSERT INTO rate_limits (name, tokens) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING", [this.name, this.burst])
      .catch((error: unknown) => {
        this.ready = null;
        throw error;
      });
    return this.ready;
  }
}
