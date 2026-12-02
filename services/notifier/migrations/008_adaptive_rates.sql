-- The sending rate is no longer a constant from configuration. Each channel's
-- bucket carries its CURRENT rate, which the workers lower when the provider
-- pushes back or slows down, and raise again when it is healthy and there is
-- more to send. The configured rate becomes the ceiling.
--
-- Like the tokens themselves, the rate has to be shared: one instance that has
-- been told to slow down must slow everyone down.
ALTER TABLE rate_limits
  -- Sends per second right now. NULL means "never adjusted": the ceiling applies.
  ADD COLUMN rate        double precision,
  -- When, by which instance, and why it was last changed.
  ADD COLUMN adjusted_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN adjusted_by text,
  ADD COLUMN adjustment  text;
