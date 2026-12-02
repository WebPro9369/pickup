# One thing we asked the notifier to tell a user, and what became of it.
#
#   pending    created here, not yet handed to the notifier
#   accepted   the notifier has stored it (it answered 202)
#   sent       a provider took it on some channel; delivery is still to come   (webhook)
#   delivered  it reached the user, on the channel in `delivered_via`          (webhook)
#   failed     no channel got through; `last_error` says what happened on each  (webhook)
#   rejected   the notifier refused the request (e.g. unknown template)
#
# The notifier works in the background - trying e-mail, then push, then SMS,
# according to the plan we send it - and reports each step by webhook
# (Internal::NotificationEventsController). Webhooks are at-least-once and
# unordered - "delivered" can arrive before "sent" - so every transition here
# is safe to apply twice and a notification only ever moves forwards.
class Notification < ApplicationRecord
  # In order of progress. A notification never moves to a lower rank.
  PROGRESS = { "pending" => 0, "accepted" => 1, "sent" => 2, "delivered" => 3, "failed" => 3, "rejected" => 3 }.freeze
  STATUSES = PROGRESS.keys.freeze
  FINAL_STATUSES = %w[delivered failed rejected].freeze

  # How hard to try for each kind of notification: which channels, in order,
  # and how long each gets before the next is tried as well. Channels a user
  # has no address for are passed over by the notifier.
  PLANS = {
    # People are about to leave the house: make sure this one arrives.
    "event_cancelled" => { channels: %w[email push sms], fallback_after: 2.minutes }
  }.freeze
  DEFAULT_PLAN = { channels: %w[email], fallback_after: nil }.freeze

  # Kinds of notification that come in bursts and are better read together:
  # the notifier holds them briefly and sends each person one digest per event.
  DIGESTED = %w[comment_created].freeze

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

  def plan
    PLANS.fetch(template, DEFAULT_PLAN)
  end

  # Notifications about the same event share a queue lane in the notifier, so
  # one very busy event can't delay everybody else's mail.
  def group
    event_id = data["event_id"]
    "event:#{event_id}" if event_id.present?
  end

  # How the notifier should batch this notification with others, if at all.
  def digest
    return unless DIGESTED.include?(template) && group

    { key: "#{template}:#{group}", window: Rails.configuration.x.notifier.comment_digest_window }
  end

  def final?
    FINAL_STATUSES.include?(status)
  end

  # The notifier stored it. A webhook may already have arrived (it races with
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

  # Applies a status webhook: "sent", "delivered" or "failed".
  # `at` is when that step happened. `sent_at` is when a provider first took
  # it, if the webhook says; it matters when "delivered" overtakes "sent".
  def record_outcome!(status:, at:, error: nil, sent_at: nil, via: nil)
    with_lock do
      next if final? || !PROGRESS.key?(status) || PROGRESS[status] <= PROGRESS[self.status]

      case status
      when "sent" then update!(status: "sent", sent_at: at, last_error: nil)
      # Being delivered implies having been sent, even if we never heard so.
      when "delivered"
        update!(status: "delivered", delivered_at: at, delivered_via: via, sent_at: self.sent_at || sent_at || at, last_error: nil)
      when "failed" then update!(status: "failed", failed_at: at, last_error: error)
      end
    end
  end
end
