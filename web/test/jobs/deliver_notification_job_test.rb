require "test_helper"

class DeliverNotificationJobTest < ActiveJob::TestCase
  test "delivers through the notifier" do
    request = stub_notifier

    DeliverNotificationJob.perform_now(users(:maya).id, "participant_joined", { participant_name: "Sam" })

    assert_requested request, times: 1
  end

  test "retries while the notifier is unavailable" do
    stub_notifier(status: 502, body: { error: "provider_unavailable" })

    assert_enqueued_with(job: DeliverNotificationJob) do
      DeliverNotificationJob.perform_now(users(:maya).id, "participant_joined", {})
    end
  end

  test "retries until it goes through" do
    stub_request(:post, NOTIFIER_URL)
      .to_return({ status: 502, body: "{}" }, { status: 502, body: "{}" }, { status: 202, body: { status: "sent" }.to_json })

    perform_enqueued_jobs do
      DeliverNotificationJob.perform_later(users(:maya).id, "participant_joined", {})
    end

    assert_requested :post, NOTIFIER_URL, times: 3
  end

  test "drops notifications the notifier rejects" do
    stub_notifier(status: 422, body: { error: "unknown_template" })

    assert_no_enqueued_jobs do
      DeliverNotificationJob.perform_now(users(:maya).id, "nope", {})
    end
  end

  test "drops notifications for users who no longer exist" do
    assert_nothing_raised { DeliverNotificationJob.perform_now(-1, "participant_joined", {}) }
    assert_not_requested :post, NOTIFIER_URL
  end
end
