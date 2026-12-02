require "test_helper"

class DeliverNotificationJobTest < ActiveJob::TestCase
  setup do
    @notification = Notification.create!(
      user: users(:leo), template: "participant_joined", data: { participant_name: "Sam", event_title: "Basketball", event_id: 7 }
    )
  end

  test "hands the notification to the notifier and records its id" do
    request = stub_notifier(body: { id: "44444444-4444-4444-8444-444444444444", status: "pending" }).with(
      # A hash, not a JSON string: the data comes back from a jsonb column in its own key order.
      body: {
        to: { user_id: users(:leo).id, email: "leo@example.com", name: "Leo" },
        template: "participant_joined",
        data: { participant_name: "Sam", event_title: "Basketball", event_id: 7 },
        reference: @notification.id.to_s,
        channels: %w[email],
        group: "event:7"
      }
    )

    DeliverNotificationJob.perform_now(@notification.id)

    assert_requested request, times: 1
    assert @notification.reload.accepted?
    assert_equal "44444444-4444-4444-8444-444444444444", @notification.notifier_id
  end

  test "an important notification is sent with its full plan: every channel, and a fallback time" do
    cancelled = Notification.create!(user: users(:maya), template: "event_cancelled", data: { event_title: "Basketball" })
    request = stub_notifier.with(
      body: hash_including(
        "to" => hash_including("phone" => "+15551230001", "push_token" => "device-token-maya"),
        "channels" => %w[email push sms], "fallback_after_ms" => 120_000
      )
    )

    DeliverNotificationJob.perform_now(cancelled.id)

    assert_requested request
  end

  test "a comment notification asks to be digested with the others on its event" do
    comment = Notification.create!(user: users(:leo), template: "comment_created", data: { author_name: "Sam", event_title: "Basketball", excerpt: "hi", event_id: 7 })
    request = stub_notifier(body: { id: SecureRandom.uuid, status: "held" }).with(
      body: hash_including("group" => "event:7", "digest" => { "key" => "comment_created:event:7", "window_ms" => 60_000 })
    )

    DeliverNotificationJob.perform_now(comment.id)

    assert_requested request
    assert comment.reload.accepted?, "held by the notifier is still accepted as far as we are concerned"
  end

  test "does nothing for a notification that was already handed over" do
    DeliverNotificationJob.perform_now(notifications(:accepted).id)

    assert_not_requested :post, NOTIFIER_URL
  end

  test "retries while the notifier is unavailable, leaving the notification pending" do
    stub_notifier(status: 503, body: { error: "unavailable" })

    assert_enqueued_with(job: DeliverNotificationJob, args: [ @notification.id ]) do
      DeliverNotificationJob.perform_now(@notification.id)
    end
    assert @notification.reload.pending?
  end

  test "retries until it goes through" do
    stub_request(:post, NOTIFIER_URL).to_timeout.then.to_return(status: 503, body: "{}").then
      .to_return(status: 202, body: { id: SecureRandom.uuid, status: "queued" }.to_json)

    perform_enqueued_jobs do
      DeliverNotificationJob.perform_later(@notification.id)
    end

    assert_requested :post, NOTIFIER_URL, times: 3
    assert @notification.reload.accepted?
  end

  test "marks the notification rejected when the notifier refuses it" do
    stub_notifier(status: 422, body: { error: "invalid_template", message: "Unknown template \"nope\"" })

    assert_no_enqueued_jobs do
      DeliverNotificationJob.perform_now(@notification.id)
    end

    assert @notification.reload.rejected?
    assert_equal "Unknown template \"nope\"", @notification.last_error
  end

  test "drops jobs for notifications that no longer exist" do
    assert_nothing_raised { DeliverNotificationJob.perform_now(-1) }
    assert_not_requested :post, NOTIFIER_URL
  end
end
