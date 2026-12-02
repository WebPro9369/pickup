-- A notification is no longer one e-mail. It is a plan - "e-mail, then push if
-- that has not arrived in two minutes, then SMS" - carried out as one delivery
-- per channel.
--
--   notifications   what the caller asked for, and how it ended overall
--   deliveries      one attempt chain on one channel: everything that used to
--                   live on the notification row (queue position, lease,
--                   verification, provider message id) now lives here
--
-- The existing table already is the delivery queue, so it becomes `deliveries`
-- and a new parent table is put above it. Each existing row gets a parent with
-- the SAME id: ids that callers and the provider already hold stay valid.

ALTER TABLE notifications RENAME TO deliveries;
ALTER TABLE deliveries RENAME CONSTRAINT notifications_pkey TO deliveries_pkey;
ALTER TABLE deliveries DROP CONSTRAINT notifications_status_check;
ALTER INDEX notifications_lease_idx RENAME TO deliveries_lease_idx;
ALTER INDEX notifications_verify_idx RENAME TO deliveries_verify_idx;
ALTER INDEX notifications_provider_message_idx RENAME TO deliveries_provider_message_idx;
DROP INDEX notifications_due_idx;

CREATE TABLE notifications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Opaque value from the caller, echoed back in webhooks.
  reference         text,
  recipient         jsonb NOT NULL,
  template          text NOT NULL,
  data              jsonb NOT NULL DEFAULT '{}',
  -- Deliveries for different groups take turns, so one busy group (an event
  -- with two hundred comments) cannot hold up everyone else. NULL is a group too.
  group_key         text,
  -- Channels to try, in order: ["email", "push", "sms"].
  plan              jsonb NOT NULL DEFAULT '["email"]',
  -- How long a channel gets to deliver before the next one is started as well.
  -- NULL: only move on when a channel has definitely not delivered.
  fallback_after_ms integer,
  -- Index into `plan` of the latest channel started.
  step              integer NOT NULL DEFAULT 0,
  -- Incremented by a replay. Deliveries of earlier runs are history.
  run               integer NOT NULL DEFAULT 1,
  -- When to start the next channel if nothing has been delivered by then.
  escalate_at       timestamptz,
  --   pending      still trying
  --   delivered    some channel got through
  --   unconfirmed  a provider took it, but delivery was never confirmed; may still become delivered
  --   failed       no channel got through (a "dead letter")
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'delivered', 'unconfirmed', 'failed')),
  delivered_via     text,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- First time any provider accepted it.
  sent_at           timestamptz,
  delivered_at      timestamptz,
  failed_at         timestamptz
);

INSERT INTO notifications (id, reference, recipient, template, data, status, delivered_via, last_error,
                           created_at, updated_at, sent_at, delivered_at, failed_at)
SELECT id, reference, recipient, template, data,
       CASE status WHEN 'delivered' THEN 'delivered' WHEN 'bounced' THEN 'failed' WHEN 'failed' THEN 'failed' ELSE 'pending' END,
       CASE WHEN status = 'delivered' THEN 'email' END,
       CASE WHEN status IN ('bounced', 'failed') THEN last_error END,
       created_at, updated_at, sent_at, delivered_at, COALESCE(failed_at, bounced_at)
  FROM deliveries;

ALTER TABLE deliveries
  ADD COLUMN notification_id uuid,
  ADD COLUMN channel         text NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'push', 'sms')),
  -- The e-mail address, device token or phone number this delivery goes to.
  ADD COLUMN address         text,
  ADD COLUMN run             integer NOT NULL DEFAULT 1,
  ADD COLUMN step            integer NOT NULL DEFAULT 0,
  ADD COLUMN group_key       text;

UPDATE deliveries SET notification_id = id, address = recipient ->> 'email';

ALTER TABLE deliveries
  ALTER COLUMN notification_id SET NOT NULL,
  ALTER COLUMN channel DROP DEFAULT,
  ALTER COLUMN subject DROP NOT NULL,
  ADD CONSTRAINT deliveries_notification_id_fkey FOREIGN KEY (notification_id) REFERENCES notifications (id) ON DELETE CASCADE,
  DROP COLUMN reference,
  DROP COLUMN recipient,
  DROP COLUMN template,
  DROP COLUMN data,
  --   queued -> sending -> sent -> delivered | bounced | unconfirmed
  --                |  \-> verifying -> sent | queued | failed
  --                \-> failed
  --   suppressed   never queued: the address is on the suppression list
  --   skipped      never queued: the recipient has no address for this channel
  --   cancelled    was queued, but another channel delivered first
  ADD CONSTRAINT deliveries_status_check CHECK (status IN (
    'queued', 'sending', 'verifying', 'sent', 'delivered', 'bounced', 'unconfirmed', 'failed',
    'suppressed', 'skipped', 'cancelled'
  ));

-- Webhook events are about notifications, which now live in the new table.
ALTER TABLE webhook_events DROP CONSTRAINT webhook_events_notification_id_fkey;
ALTER TABLE webhook_events
  ADD CONSTRAINT webhook_events_notification_id_fkey FOREIGN KEY (notification_id) REFERENCES notifications (id) ON DELETE CASCADE;

-- Due work, per channel, laid out so "the oldest few of each group" is an index scan.
CREATE INDEX deliveries_due_idx ON deliveries (channel, group_key, next_attempt_at, created_at) WHERE status = 'queued';
CREATE INDEX deliveries_notification_idx ON deliveries (notification_id, run);
CREATE INDEX notifications_escalate_idx ON notifications (escalate_at) WHERE status = 'pending' AND escalate_at IS NOT NULL;
CREATE INDEX notifications_dead_letter_idx ON notifications (failed_at DESC, id) WHERE status = 'failed';
CREATE INDEX notifications_finished_idx ON notifications (updated_at) WHERE status <> 'pending';
CREATE INDEX webhook_events_finished_idx ON webhook_events (created_at) WHERE delivered_at IS NOT NULL OR abandoned_at IS NOT NULL;

-- One transaction can now write two events (a receipt for a send we never
-- recorded yields "sent" and then "delivered"). `now()` is the transaction's
-- start time and would give both the same timestamp; the wall clock keeps them
-- in the order they were written.
ALTER TABLE webhook_events ALTER COLUMN created_at SET DEFAULT clock_timestamp();
