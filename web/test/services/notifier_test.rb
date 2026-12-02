require "test_helper"

class NotifierTest < ActiveSupport::TestCase
  SECRET = Rails.configuration.x.notifier.webhook_secret
  BODY = '{"type":"notification.sent"}'.freeze

  def signature(body: BODY, secret: SECRET, at: Time.current)
    "t=#{at.to_i},v1=#{OpenSSL::HMAC.hexdigest('SHA256', secret, "#{at.to_i}.#{body}")}"
  end

  test "deliver posts the recipient with every address they have, the template, data and our reference" do
    maya = users(:maya)
    request = stub_notifier.with(
      body: {
        to: { user_id: maya.id, email: "maya@example.com", name: "Maya", phone: "+15551230001", push_token: "device-token-maya" },
        template: "participant_joined",
        data: { participant_name: "Sam" },
        reference: "17"
      }.to_json,
      headers: { "Authorization" => "Bearer dev-internal-token" }
    )

    response = Notifier.deliver(user: maya, template: "participant_joined", data: { participant_name: "Sam" }, reference: "17")

    assert_equal "pending", response["status"]
    assert_requested request
  end

  test "deliver passes on the channel plan, the fallback time and digest window in milliseconds, and the group" do
    leo = users(:leo)
    request = stub_notifier.with(
      body: {
        to: { user_id: leo.id, email: "leo@example.com", name: "Leo" },
        template: "event_cancelled",
        data: {},
        channels: %w[email push sms],
        fallback_after_ms: 120_000,
        group: "event:7",
        digest: { key: "comment_created:event:7", window_ms: 60_000 }
      }.to_json
    )

    Notifier.deliver(
      user: leo, template: "event_cancelled", channels: %w[email push sms], fallback_after: 2.minutes, group: "event:7",
      digest: { key: "comment_created:event:7", window: 1.minute }
    )

    assert_requested request
  end

  test "requests are spread over every notifier instance" do
    urls = [ "http://localhost:4002", "http://localhost:4003" ]
    stubs = urls.map { |url| stub_request(:post, "#{url}/notifications").to_return(status: 202, body: { id: SecureRandom.uuid, status: "queued" }.to_json) }
    previous, Rails.configuration.x.notifier.urls = Rails.configuration.x.notifier.urls, urls

    40.times { Notifier.deliver(user: users(:maya), template: "participant_joined") }

    stubs.each { |stub| assert_requested stub, at_least_times: 1 }
  ensure
    Rails.configuration.x.notifier.urls = previous
  end

  test "accepts a fresh signature over the exact body" do
    assert Notifier.valid_signature?(signature, BODY)
  end

  test "rejects a signature for a different body or made with a different secret" do
    assert_not Notifier.valid_signature?(signature, BODY + " ")
    assert_not Notifier.valid_signature?(signature(secret: "someone-else"), BODY)
  end

  test "rejects a stale signature, and one whose timestamp was altered" do
    assert_not Notifier.valid_signature?(signature(at: 6.minutes.ago), BODY)
    assert_not Notifier.valid_signature?(signature(at: 6.minutes.ago).sub(/t=\d+/, "t=#{Time.current.to_i}"), BODY)
  end

  test "rejects missing and malformed headers" do
    [ nil, "", "garbage", "t=abc,v1=def", "v1=#{'a' * 64}" ].each do |header|
      assert_not Notifier.valid_signature?(header, BODY), header.inspect
    end
  end
end
