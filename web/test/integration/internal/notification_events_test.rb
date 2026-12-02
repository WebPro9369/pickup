require "test_helper"

class Internal::NotificationEventsTest < ActionDispatch::IntegrationTest
  # What the notifier sends. Note the status inside: a notification that was merely
  # sent is still "pending" overall, so it is the event type that says what happened.
  def event_for(notification, type: "notification.sent", **details)
    overall = { "notification.delivered" => "delivered", "notification.failed" => "failed" }.fetch(type, "pending")
    {
      id: SecureRandom.uuid, type: type, occurred_at: "2026-01-01T10:00:00Z", channel: details[:delivered_via],
      notification: { id: notification.notifier_id, reference: notification.id.to_s, status: overall, **details }
    }
  end

  test "a sent event marks the notification sent" do
    notification = notifications(:accepted)

    post_notifier_webhook event_for(notification)

    assert_response :no_content
    assert notification.reload.sent?
    assert_equal Time.utc(2026, 1, 1, 10), notification.sent_at
  end

  test "a delivered event settles the notification and says which channel got through" do
    post_notifier_webhook event_for(notifications(:sent), type: "notification.delivered", delivered_via: "push")

    assert_response :no_content
    assert_equal [ "delivered", "push" ], notifications(:sent).reload.values_at(:status, :delivered_via)
  end

  test "event types we have no use for are acknowledged and ignored" do
    assert_no_changes -> { notifications(:sent).reload.attributes } do
      post_notifier_webhook event_for(notifications(:sent), type: "notification.unconfirmed")
    end

    assert_response :no_content
  end

  test "a delivered event carries the send time, for when it arrives first" do
    notification = notifications(:accepted)

    post_notifier_webhook event_for(notification, type: "notification.delivered", sent_at: "2026-01-01T09:59:57Z")

    assert_equal [ Time.utc(2026, 1, 1, 10), Time.utc(2026, 1, 1, 9, 59, 57) ], notification.reload.values_at(:delivered_at, :sent_at)
  end

  test "events arriving out of order never move a notification backwards" do
    notification = notifications(:accepted)

    post_notifier_webhook event_for(notification, type: "notification.delivered")
    post_notifier_webhook event_for(notification, type: "notification.sent")

    assert_response :no_content
    assert notification.reload.delivered?
  end

  test "a failed event records why" do
    notification = notifications(:accepted)

    post_notifier_webhook event_for(notification, type: "notification.failed", last_error: "Provider answered 503")

    assert_response :no_content
    assert_equal [ "failed", "Provider answered 503" ], notification.reload.values_at(:status, :last_error)
  end

  test "the same event delivered twice is harmless" do
    notification = notifications(:accepted)
    event = event_for(notification)

    post_notifier_webhook event
    assert_no_changes -> { notification.reload.updated_at } do
      post_notifier_webhook event
    end

    assert_response :no_content
  end

  test "an event that arrives before we stored the notifier's id still finds its notification" do
    notification = Notification.create!(user: users(:leo), template: "event_cancelled")

    post_notifier_webhook event_for(notification)

    assert notification.reload.sent?
  end

  test "events for unknown references are acknowledged so they are not retried forever" do
    post_notifier_webhook({ id: SecureRandom.uuid, type: "notification.sent", notification: { reference: "999999", status: "pending" } })
    assert_response :no_content

    post_notifier_webhook({ id: SecureRandom.uuid, type: "notification.sent", notification: { status: "pending" } })
    assert_response :no_content
  end

  test "a correctly signed body that is not an event is a bad request" do
    post_notifier_webhook [ "not", "an", "event" ]

    assert_response :bad_request
  end

  test "requests with a bad, stale or missing signature are refused and change nothing" do
    notification = notifications(:accepted)

    post_notifier_webhook event_for(notification), secret: "not-the-secret"
    assert_response :unauthorized

    post_notifier_webhook event_for(notification), at: 10.minutes.ago
    assert_response :unauthorized

    post internal_notification_events_path, params: event_for(notification).to_json, headers: { "Content-Type" => "application/json" }
    assert_response :unauthorized

    assert notification.reload.accepted?
  end
end
