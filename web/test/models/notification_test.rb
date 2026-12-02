require "test_helper"

class NotificationTest < ActiveSupport::TestCase
  AT = Time.zone.parse("2026-01-01 10:00:00")

  def pending_notification
    Notification.create!(user: users(:leo), template: "event_cancelled")
  end

  test "deliver_later records the notification and enqueues its hand-over" do
    notification = Notification.deliver_later(user_id: users(:leo).id, template: "event_cancelled", data: { event_title: "Run" })

    assert notification.pending?
    assert_equal({ "event_title" => "Run" }, notification.data)
    assert_enqueued_with(job: DeliverNotificationJob, args: [ notification.id ])
  end

  test "accepted! stores the notifier's id" do
    notification = pending_notification

    notification.accepted!("44444444-4444-4444-8444-444444444444")

    assert notification.reload.accepted?
    assert_equal "44444444-4444-4444-8444-444444444444", notification.notifier_id
    assert_not_nil notification.accepted_at
  end

  test "accepted! arriving after a webhook keeps the further status" do
    notification = pending_notification
    notification.record_outcome!(status: "sent", at: AT)

    notification.accepted!("44444444-4444-4444-8444-444444444444")

    assert notification.reload.sent?, "the webhook won the race with the HTTP response"
    assert_equal "44444444-4444-4444-8444-444444444444", notification.notifier_id
  end

  test "record_outcome! follows a notification through sent to delivered" do
    notification = notifications(:accepted)

    notification.record_outcome!(status: "sent", at: AT)
    assert_equal [ "sent", AT ], notification.reload.values_at(:status, :sent_at)
    assert_not notification.final?

    notification.record_outcome!(status: "delivered", at: AT + 2.seconds)
    assert_equal [ "delivered", AT + 2.seconds, AT ], notification.reload.values_at(:status, :delivered_at, :sent_at)
    assert notification.final?
  end

  test "record_outcome! records a bounce and a failure with their reasons" do
    bounced = notifications(:sent)
    bounced.record_outcome!(status: "bounced", at: AT, error: "mailbox does not exist")
    assert_equal [ "bounced", AT, "mailbox does not exist" ], bounced.reload.values_at(:status, :bounced_at, :last_error)

    failed = notifications(:accepted)
    failed.record_outcome!(status: "failed", at: AT, error: "provider answered 503")
    assert_equal [ "failed", AT, "provider answered 503" ], failed.reload.values_at(:status, :failed_at, :last_error)
  end

  test "webhooks out of order: delivered before sent is delivered, and a late sent changes nothing" do
    notification = notifications(:accepted)

    notification.record_outcome!(status: "delivered", at: AT)
    assert_equal [ "delivered", AT, AT ], notification.reload.values_at(:status, :delivered_at, :sent_at)

    assert_no_changes -> { notification.reload.attributes } do
      notification.record_outcome!(status: "sent", at: AT - 1.second)
    end
  end

  test "delivered overtaking sent takes the send time from the webhook when it has one" do
    notification = notifications(:accepted)

    notification.record_outcome!(status: "delivered", at: AT, sent_at: AT - 3.seconds)

    assert_equal [ "delivered", AT, AT - 3.seconds ], notification.reload.values_at(:status, :delivered_at, :sent_at)
  end

  test "a send time we already recorded is not replaced" do
    notification = notifications(:sent)
    recorded = notification.sent_at

    notification.record_outcome!(status: "delivered", at: AT, sent_at: AT - 3.seconds)

    assert_equal recorded, notification.reload.sent_at
  end

  test "the same webhook twice changes nothing the second time" do
    notification = notifications(:accepted)
    notification.record_outcome!(status: "sent", at: AT)

    assert_no_changes -> { notification.reload.attributes } do
      notification.record_outcome!(status: "sent", at: AT + 1.minute)
    end
  end

  test "a final status is never overwritten" do
    delivered = notifications(:delivered)

    assert_no_changes -> { delivered.reload.attributes } do
      delivered.record_outcome!(status: "bounced", at: Time.current, error: "late and contradictory")
      delivered.record_outcome!(status: "failed", at: Time.current, error: "late and contradictory")
      delivered.rejected!("nope")
    end
  end

  test "an unknown outcome changes nothing" do
    assert_no_changes -> { notifications(:accepted).reload.attributes } do
      notifications(:accepted).record_outcome!(status: "exploded", at: Time.current)
    end
  end
end
