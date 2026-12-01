import type pg from "pg";
import { transaction } from "./db.ts";

export type BreakerState = "closed" | "open" | "half_open";

export interface Permit {
  /** How many sends may start right now; between 0 and what was asked for. */
  permits: number;
  state: BreakerState;
  /** True when the permit is the single trial send of a half-open breaker, owned by the caller. */
  trial: boolean;
  /** When no permits were given: how long until asking again is worthwhile. */
  retryInMs: number;
}

export interface BreakerOptions {
  /** Consecutive failed sends that open the breaker. */
  failureThreshold: number;
  /** How long the breaker stays open before one trial send is allowed. */
  cooldownMs: number;
  /** If the instance running the trial has not reported back after this long, another may take over. */
  trialTimeoutMs: number;
}

type OnChange = (state: BreakerState, previous: BreakerState) => void;

/**
 * Stops every notifier instance hammering a provider that is clearly down.
 *
 *   closed     normal operation; consecutive failures are counted
 *   open       nothing is sent until `cooldownMs` has passed
 *   half_open  exactly one trial send, by exactly one instance:
 *              success closes the breaker, failure opens it for another cooldown
 *
 * The state lives in Postgres because the decision has to be collective: with
 * a breaker per process, one instance would keep sending while another had
 * given up, and each would run its own trial.
 */
export class SharedCircuitBreaker {
  private readonly pool: pg.Pool;
  private readonly name: string;
  private readonly options: BreakerOptions;
  private readonly onChange: OnChange;
  private ready: Promise<unknown> | null = null;

  constructor(pool: pg.Pool, name: string, options: BreakerOptions, onChange: OnChange = () => {}) {
    this.pool = pool;
    this.name = name;
    this.options = options;
    this.onChange = onChange;
  }

  /** Asks to start up to `wanted` sends on behalf of `owner`. */
  async permits(wanted: number, owner: string): Promise<Permit> {
    await this.ensureRow();

    // The common case - closed - needs no lock and no write.
    const glance = await this.pool.query<{ state: BreakerState }>("SELECT state FROM circuit_breakers WHERE name = $1", [this.name]);
    if (glance.rows[0]?.state === "closed") return { permits: wanted, state: "closed", trial: false, retryInMs: 0 };

    const { cooldownMs, trialTimeoutMs } = this.options;
    const decision = await transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ state: BreakerState; open_ms: number | null; trial_ms: number | null; trial_owner: string | null }>(
        `SELECT state, trial_owner,
                EXTRACT(EPOCH FROM (clock_timestamp() - opened_at)) * 1000 AS open_ms,
                EXTRACT(EPOCH FROM (clock_timestamp() - trial_started_at)) * 1000 AS trial_ms
           FROM circuit_breakers WHERE name = $1 FOR UPDATE`,
        [this.name]
      );
      const row = rows[0]!;
      const startTrial = async (previous: BreakerState): Promise<Permit & { previous: BreakerState }> => {
        await client.query(
          "UPDATE circuit_breakers SET state = 'half_open', trial_owner = $2, trial_started_at = clock_timestamp() WHERE name = $1",
          [this.name, owner]
        );
        return { permits: Math.min(wanted, 1), state: "half_open", trial: true, retryInMs: 0, previous };
      };

      switch (row.state) {
        case "closed": // closed between the glance and the lock
          return { permits: wanted, state: row.state, trial: false, retryInMs: 0, previous: row.state };
        case "open": {
          const remaining = cooldownMs - Number(row.open_ms ?? 0);
          if (remaining > 0) return { permits: 0, state: row.state, trial: false, retryInMs: Math.ceil(remaining), previous: row.state };
          return wanted > 0 ? startTrial("open") : { permits: 0, state: row.state, trial: false, retryInMs: 0, previous: row.state };
        }
        case "half_open": {
          // Free (its owner gave it back), or abandoned (its owner died or stalled): take it over.
          const remaining = row.trial_owner === null ? 0 : trialTimeoutMs - Number(row.trial_ms ?? 0);
          if (remaining > 0) return { permits: 0, state: row.state, trial: false, retryInMs: Math.ceil(remaining), previous: row.state };
          return wanted > 0 ? startTrial("half_open") : { permits: 0, state: row.state, trial: false, retryInMs: 0, previous: row.state };
        }
      }
    });

    const { previous, ...permit } = decision;
    if (permit.state !== previous) this.onChange(permit.state, previous);
    return permit;
  }

  /** A send worked. Resets the failure count; closes the breaker if this was the trial. */
  async success(owner: string): Promise<void> {
    await this.apply(
      `UPDATE circuit_breakers
          SET state = 'closed', failures = 0, trial_owner = NULL, trial_started_at = NULL
        WHERE name = $1
          AND ((state = 'closed' AND failures > 0) OR (state = 'half_open' AND trial_owner = $2))
        RETURNING state`,
      [this.name, owner]
    );
  }

  /** A send failed in a way that says something about the provider's health. */
  async failure(owner: string): Promise<void> {
    await this.apply(
      `UPDATE circuit_breakers
          SET failures = failures + 1,
              state = CASE WHEN state = 'half_open' OR failures + 1 >= $3 THEN 'open' ELSE state END,
              opened_at = CASE WHEN state = 'half_open' OR failures + 1 >= $3 THEN clock_timestamp() ELSE opened_at END,
              trial_owner = NULL, trial_started_at = NULL
        WHERE name = $1
          AND (state = 'closed' OR (state = 'half_open' AND trial_owner = $2))
        RETURNING state`,
      [this.name, owner, this.options.failureThreshold]
    );
  }

  /** Gives back a trial that was granted but never used (there turned out to be nothing to send). */
  async abandonTrial(owner: string): Promise<void> {
    await this.pool.query(
      "UPDATE circuit_breakers SET trial_owner = NULL, trial_started_at = NULL WHERE name = $1 AND state = 'half_open' AND trial_owner = $2",
      [this.name, owner]
    );
  }

  /** Current state, for /stats. An open breaker whose cooldown has passed still reads `open` until someone asks for a permit. */
  async snapshot(): Promise<{ state: BreakerState; failures: number; retryInMs: number }> {
    await this.ensureRow();
    const { rows } = await this.pool.query<{ state: BreakerState; failures: number; open_ms: number | null }>(
      "SELECT state, failures, EXTRACT(EPOCH FROM (clock_timestamp() - opened_at)) * 1000 AS open_ms FROM circuit_breakers WHERE name = $1",
      [this.name]
    );
    const row = rows[0]!;
    const retryInMs = row.state === "open" ? Math.max(Math.ceil(this.options.cooldownMs - Number(row.open_ms ?? 0)), 0) : 0;
    return { state: row.state, failures: row.failures, retryInMs };
  }

  /** Runs a state-changing UPDATE and reports the transition, if there was one. */
  private async apply(update: string, params: unknown[]): Promise<void> {
    await this.ensureRow();
    const { rows } = await this.pool.query<{ previous: BreakerState; current: BreakerState | null }>(
      `WITH before AS (SELECT state FROM circuit_breakers WHERE name = $1 FOR UPDATE),
            changed AS (${update})
       SELECT (SELECT state FROM before) AS previous, (SELECT state FROM changed) AS current`,
      params
    );
    const { previous, current } = rows[0]!;
    if (current && current !== previous) this.onChange(current, previous);
  }

  private ensureRow(): Promise<unknown> {
    this.ready ??= this.pool
      .query("INSERT INTO circuit_breakers (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [this.name])
      .catch((error: unknown) => {
        this.ready = null;
        throw error;
      });
    return this.ready;
  }
}
