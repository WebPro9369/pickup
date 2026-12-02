-- Digests: twenty "new comment" e-mails in five minutes should be one e-mail.
--
-- A notification posted with a digest key is not sent straight away. It is
-- HELD until its bucket's window closes. Then:
--
--   one notification in the bucket   -> it is simply released and sent as itself
--   several                          -> one new "digest" notification is created
--                                       to stand for them all; the held ones are
--                                       MERGED INTO it and mirror its fate
--
-- The caller still hears about each of its own notifications: whatever happens
-- to the digest is reported once per member.
ALTER TABLE notifications
  -- "<user id>:<key from the caller>". Notifications with the same value are digested together.
  ADD COLUMN digest_key  text,
  -- While held: when this notification's window closes.
  ADD COLUMN release_at  timestamptz,
  -- For a member of a digest: the digest notification that carries it.
  ADD COLUMN merged_into uuid REFERENCES notifications (id) ON DELETE SET NULL;

ALTER TABLE notifications DROP CONSTRAINT notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('held', 'pending', 'delivered', 'unconfirmed', 'failed'));

CREATE INDEX notifications_held_idx ON notifications (digest_key, release_at) WHERE status = 'held';
CREATE INDEX notifications_members_idx ON notifications (merged_into) WHERE merged_into IS NOT NULL;
