-- "The provider accepted it" is no longer the end of the story.
--
--   queued -> sending -> sent -> delivered | bounced      (receipt, or we asked)
--                |  \
--                |   -> verifying -> sent | queued | failed
--                v         ^
--              failed      +-- the send's outcome is unknown (timeout, or the
--                              worker died mid-send); ask the provider before
--                              doing anything else
ALTER TABLE notifications DROP CONSTRAINT notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('queued', 'sending', 'verifying', 'sent', 'delivered', 'bounced', 'failed'));

ALTER TABLE notifications
  -- When the current/last send attempt started. The provider's search lags, so
  -- "not found" only means "not sent" once enough time has passed since this.
  ADD COLUMN attempted_at timestamptz,
  -- When to next ask the provider about this row: the outcome of an unknown
  -- send (verifying), or a receipt that is overdue (sent). NULL = don't.
  ADD COLUMN verify_at    timestamptz,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN bounced_at   timestamptz;

DROP INDEX notifications_lease_idx;
CREATE INDEX notifications_lease_idx ON notifications (locked_until) WHERE status = 'sending';
CREATE INDEX notifications_verify_idx ON notifications (verify_at)
  WHERE status IN ('verifying', 'sent') AND verify_at IS NOT NULL;
CREATE UNIQUE INDEX notifications_provider_message_idx ON notifications (provider_message_id)
  WHERE provider_message_id IS NOT NULL;
