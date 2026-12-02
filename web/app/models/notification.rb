# One e-mail we asked the notifier to send, and what became of it.
#
#   pending    created here, not yet handed to the notifier
#   accepted   the notifier has queued it (it answered 202)
#   sent       the e-mail provider took it; delivery is still to come   (webhook)
#   delivered  it reached the recipient's mailbox                       (webhook)
#   bounced    the provider could not deliver it, e.g. no such mailbox  (webhook)
#   failed     the notifier gave up without the provider taking it      (webhook)
#   rejected   the notifier refused the request (e.g. unknown template)
#
# The notifier works in the background and reports each step by webhook
# (Internal::NotificationEventsController). Webhooks are at-least-once and
# unordered - "delivered" can arrive before "sent" - so every transition here
# is safe to apply twice and a notification only ever moves forwards.
class Notification < ApplicationRecord
  # In order of progress. A notification never moves to a lower rank.
  PROGRESS = { "pending" => 0, "accepted" => 1, "sent" => 2, "delivered" => 3, "bounced" => 3, "failed" => 3, "rejected" => 3 }.freeze
  STATUSES = PROGRESS.keys.freeze
  FINAL_STATUSES = %w[delivered bounced failed rejected].freeze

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

  # The notifier queued it. A webhook may already have arrived (it races with
  # the HTTP response), in which case only the id is new.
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

  # Applies a status webhook: "sent", "delivered", "bounced" or "failed".
  # `at` is when that step happened. `sent_at` is when the provider took the
  # e-mail, if the webhook says; it matters when "delivered" overtakes "sent".
  def record_outcome!(status:, at:, error: nil, sent_at: nil)
    with_lock do
      next if final? || !PROGRESS.key?(status) || PROGRESS[status] <= PROGRESS[self.status]

      case status
      when "sent" then update!(status: "sent", sent_at: at, last_error: nil)
      # Being delivered implies having been sent, even if we never heard so.
      when "delivered" then update!(status: "delivered", delivered_at: at, sent_at: self.sent_at || sent_at || at, last_error: nil)
      when "bounced" then update!(status: "bounced", bounced_at: at, sent_at: self.sent_at || sent_at || at, last_error: error)
      when "failed" then update!(status: "failed", failed_at: at, last_error: error)
      end
    end
  end
end
