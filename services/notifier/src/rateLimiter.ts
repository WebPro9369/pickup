import type pg from "pg";

export interface Grant {
  /** How many sends may start now; between 0 and what was asked for. */
  granted: number;
  /** If fewer were granted than asked for: how long until asking again is worthwhile. */
  retryInMs: number;
}

/**
 * A token bucket that lives in Postgres, so that every notifier instance draws
 * from the same allowance.
 *
 * The bucket holds up to `burst` tokens and refills at `perSecond`. Each send
 * costs one. Workers ask for as many tokens as they have free slots *before*
 * claiming work, claim exactly that many notifications, and give back whatever
 * they could not use - so nothing sits claimed-but-waiting, and the cost is one
 * round trip per batch rather than per e-mail.
 *
 * All arithmetic uses the database clock, in one statement, under the row lock.
 */
export class SharedRateLimiter {
  private readonly pool: pg.Pool;
  private readonly name: string;
  private readonly perSecond: number;
  private readonly burst: number;
  private ready: Promise<unknown> | null = null;

  constructor(pool: pg.Pool, name: string, options: { perSecond: number; burst: number }) {
    this.pool = pool;
    this.name = name;
    this.perSecond = options.perSecond;
    this.burst = Math.max(options.burst, 1);
  }

  async acquire(wanted: number): Promise<Grant> {
    if (wanted <= 0) return { granted: 0, retryInMs: 0 };
    await this.ensureBucket();

    const { rows } = await this.pool.query<{ granted: number; available: number; blocked_ms: number }>(
      `WITH bucket AS (
         SELECT name,
                LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - refilled_at)) * $2::float8) AS available,
                GREATEST(EXTRACT(EPOCH FROM (blocked_until - clock_timestamp())) * 1000, 0)::float8 AS blocked_ms
           FROM rate_limits
          WHERE name = $1
            FOR UPDATE
       ), decision AS (
         SELECT name, available, blocked_ms,
                CASE WHEN blocked_ms > 0 THEN 0 ELSE LEAST($4::int, FLOOR(GREATEST(available, 0))::int) END AS granted
           FROM bucket
       ), taken AS (
         -- Only a grant changes the bucket. A refusal leaves the row as it is, which
         -- keeps "tokens as of refilled_at" exact and never moves a block's end.
         UPDATE rate_limits r
            SET tokens = d.available - d.granted, refilled_at = clock_timestamp()
           FROM decision d
          WHERE r.name = d.name AND d.granted > 0
       )
       SELECT granted, available, blocked_ms FROM decision`,
      [this.name, this.perSecond, this.burst, wanted]
    );
    const { granted, available, blocked_ms: blockedMs } = rows[0]!;

    if (granted >= wanted) return { granted, retryInMs: 0 };
    // Wait out a block, or until the next whole token has trickled in.
    const untilNextToken = ((1 - (available - granted)) / this.perSecond) * 1000;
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

  /** Whole tokens available right now (0 while blocked). For /stats. */
  async available(): Promise<number> {
    await this.ensureBucket();
    const { rows } = await this.pool.query<{ available: number }>(
      `SELECT CASE WHEN blocked_until > clock_timestamp() THEN 0
                   ELSE FLOOR(GREATEST(LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - refilled_at)) * $2::float8), 0))
              END::int AS available
         FROM rate_limits WHERE name = $1`,
      [this.name, this.perSecond, this.burst]
    );
    return rows[0]?.available ?? 0;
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
