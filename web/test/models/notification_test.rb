require "test_helper"

class NotificationTest < ActiveSupport::TestCase
  test "deliver_later records the notification and enqueues its hand-over" do
    notification = Notification.deliver_later(user_id: users(:leo).id, template: "event_cancelled", data: { event_title: "Run" })

    assert notification.pending?
    assert_equal({ "event_title" => "Run" }, notification.data)
    assert_enqueued_with(job: DeliverNotificationJob, args: [ notification.id ])
  end

  test "accepted! stores the notifier's id" do
    notification = Notification.create!(user: users(:leo), template: "event_cancelled")

    notification.accepted!("33333333-3333-4333-8333-333333333333")

    assert notification.reload.accepted?
    assert_equal "33333333-3333-4333-8333-333333333333", notification.notifier_id
    assert_not_nil notification.accepted_at
  end

  test "accepted! arriving after the outcome keeps the outcome" do
    notification = Notification.create!(user: users(:leo), template: "event_cancelled")
    notification.record_outcome!(status: "sent", at: Time.current)

    notification.accepted!("33333333-3333-4333-8333-333333333333")

    assert notification.reload.sent?, "the webhook won the race with the HTTP response"
    assert_equal "33333333-3333-4333-8333-333333333333", notification.notifier_id
  end

  test "record_outcome! marks sent and failed" do
    at = Time.zone.parse("2026-01-01 10:00:00")

    notifications(:accepted).record_outcome!(status: "sent", at: at)
    assert_equal [ "sent", at ], notifications(:accepted).reload.values_at(:status, :sent_at)

    failed = Notification.create!(user: users(:leo), template: "event_cancelled", status: "accepted")
    failed.record_outcome!(status: "failed", at: at, error: "Provider answered 503")
    assert_equal [ "failed", at, "Provider answered 503" ], failed.reload.values_at(:status, :failed_at, :last_error)
  end

  test "a final status is never overwritten" do
    sent = notifications(:sent)

    assert_no_changes -> { sent.reload.attributes } do
      sent.record_outcome!(status: "failed", at: Time.current, error: "late and contradictory")
      sent.record_outcome!(status: "sent", at: 1.hour.from_now)
      sent.rejected!("nope")
    end
  end

  test "an unknown outcome changes nothing" do
    assert_no_changes -> { notifications(:accepted).reload.attributes } do
      notifications(:accepted).record_outcome!(status: "exploded", at: Time.current)
    end
  end
end
