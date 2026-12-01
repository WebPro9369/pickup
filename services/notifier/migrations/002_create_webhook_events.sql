-- Transactional outbox for status callbacks to Rails.
--
-- A row is inserted in the same transaction that moves a notification to a
-- final status, so "the status changed" and "we owe the caller a webhook" can
-- never disagree. A separate dispatcher delivers the rows, at least once.
CREATE TABLE webhook_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL REFERENCES notifications (id) ON DELETE CASCADE,
  type            text NOT NULL,
  payload         jsonb NOT NULL,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  last_error      text,
  delivered_at    timestamptz,
  abandoned_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX webhook_events_due_idx ON webhook_events (next_attempt_at, created_at)
  WHERE delivered_at IS NULL AND abandoned_at IS NULL;
