# One e-mail we asked the notifier to send, and what became of it.
#
#   pending   created here, not yet handed to the notifier
#   accepted  the notifier has queued it (it answered 202)
#   sent      the notifier reports the provider took it        (webhook)
#   failed    the notifier gave up after its own retries       (webhook)
#   rejected  the notifier refused the request (e.g. unknown template)
#
# The notifier delivers in the background and reports the outcome by webhook
# (Internal::NotificationEventsController). Webhooks are at-least-once and
# unordered, so every transition here is safe to apply twice and never moves a
# notification backwards.
class Notification < ApplicationRecord
  STATUSES = %w[pending accepted sent failed rejected].freeze
  FINAL_STATUSES = %w[sent failed rejected].freeze

  belongs_to :user

  validates :template, presence: true
  validates :status, inclusion: { in: STATUSES }

  STATUSES.each do |name|
    define_method(:"#{name}?") { status == name }
  end

  # Records the notification and hands it to the notifier in the background.
  def self.deliver_later(user_id:, template:, data: {})
    create!(user_id: user_id, template: template, data: data).tap do |notification|
      DeliverNotificationJob.perform_later(notification.id)
    end
  end

  def final?
    FINAL_STATUSES.include?(status)
  end

  # The notifier queued it. The webhook for the outcome may already have
  # arrived (it races with the HTTP response), in which case only the id is new.
  def accepted!(notifier_id)
    with_lock do
      self.notifier_id ||= notifier_id
      assign_attributes(status: "accepted", accepted_at: Time.current) if pending?
      save!
    end
  end

  def rejected!(reason)
    with_lock { update!(status: "rejected", last_error: reason, failed_at: Time.current) unless final? }
  end

  # Applies a "notification.sent" / "notification.failed" webhook.
  def record_outcome!(status:, at:, error: nil)
    with_lock do
      next if final?

      case status
      when "sent" then update!(status: "sent", sent_at: at, last_error: nil)
      when "failed" then update!(status: "failed", failed_at: at, last_error: error)
      end
    end
  end
end
