-- Addresses we must not send to again: a hard bounce or an "invalid recipient"
-- from the provider means every further attempt costs money and reputation and
-- cannot succeed. A delivery to a listed address is never queued.
CREATE TABLE suppressions (
  channel     text NOT NULL CHECK (channel IN ('email', 'push', 'sms')),
  -- Normalised: e-mail addresses are stored lower-cased.
  address     text NOT NULL,
  reason      text NOT NULL,
  -- 'bounce', 'rejected' (by the provider) or 'manual' (through the API).
  source      text NOT NULL,
  delivery_id uuid REFERENCES deliveries (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, address)
);

-- Housekeeping that should run on one instance at a time, every so often.
-- "Claiming" a run is a single UPDATE on the task's row, so no instance needs
-- to be told it is the one in charge.
CREATE TABLE maintenance_tasks (
  name        text PRIMARY KEY,
  last_run_at timestamptz NOT NULL DEFAULT '-infinity',
  last_result jsonb
);
