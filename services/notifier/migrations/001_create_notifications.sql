-- One row per notification Rails asked us to send.
--
-- Lifecycle:  queued -> sending -> sent
--                 ^         |
--                 +-- retry-+----> failed   (attempts exhausted)
--
-- A worker "claims" a row by moving it to `sending` and stamping a lease
-- (locked_by / locked_until). If the worker dies, the lease runs out and the
-- row becomes claimable again.
CREATE TABLE notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Opaque value from the caller, echoed back in webhooks so it can find its own record.
  reference           text,
  recipient           jsonb NOT NULL,
  template            text NOT NULL,
  data                jsonb NOT NULL DEFAULT '{}',
  subject             text NOT NULL,
  body                text NOT NULL,
  status              text NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  attempts            integer NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  locked_by           text,
  locked_until        timestamptz,
  last_error          text,
  provider_message_id text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  failed_at           timestamptz
);

CREATE INDEX notifications_due_idx ON notifications (next_attempt_at, created_at) WHERE status = 'queued';
CREATE INDEX notifications_lease_idx ON notifications (locked_until) WHERE status = 'sending';
