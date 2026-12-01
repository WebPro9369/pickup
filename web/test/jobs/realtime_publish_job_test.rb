require "test_helper"

class RealtimePublishJobTest < ActiveJob::TestCase
  test "publishes through the gateway" do
    request = stub_realtime

    RealtimePublishJob.perform_now("event:1", "roster.changed", { spots_left: 3 })

    assert_requested request, times: 1
  end

  test "gives up quietly after a few attempts when the gateway is down" do
    stub_request(:post, REALTIME_PUBLISH_URL).to_raise(Errno::ECONNREFUSED)

    assert_nothing_raised do
      perform_enqueued_jobs { RealtimePublishJob.perform_later("event:1", "roster.changed", {}) }
    end

    assert_requested :post, REALTIME_PUBLISH_URL, times: 3
  end
end
