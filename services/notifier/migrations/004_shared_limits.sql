-- State that every notifier instance must agree on. Keeping it in process
-- memory would give each instance its own allowance and its own opinion.

-- Token bucket. `tokens` is the level at `refilled_at`; the current level is
-- computed from the elapsed time whenever someone takes from it.
CREATE TABLE rate_limits (
  name          text PRIMARY KEY,
  tokens        double precision NOT NULL,
  refilled_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Set when the provider itself says "slow down": nobody sends before this.
  blocked_until timestamptz
);

CREATE TABLE circuit_breakers (
  name             text PRIMARY KEY,
  state            text NOT NULL DEFAULT 'closed' CHECK (state IN ('closed', 'open', 'half_open')),
  -- Consecutive failures while closed.
  failures         integer NOT NULL DEFAULT 0,
  opened_at        timestamptz,
  -- While half-open: which instance is running the single trial send, since when.
  trial_owner      text,
  trial_started_at timestamptz
);
