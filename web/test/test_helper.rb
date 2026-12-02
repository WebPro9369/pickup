ENV["RAILS_ENV"] ||= "test"
require_relative "../config/environment"
require "rails/test_help"
require "webmock/minitest"

# Tests never talk to the real Node services: stub them with WebMock.
# One notifier instance keeps the stubs simple; NotifierTest covers having several.
Rails.configuration.x.notifier.urls = [ "http://localhost:4002" ]
WebMock.disable_net_connect!(allow_localhost: false)

module ServiceStubs
  REALTIME_PUBLISH_URL = "http://localhost:4001/publish"
  NOTIFIER_URL = "http://localhost:4002/notifications"

  def stub_realtime(status: 200, body: { delivered: 1 })
    stub_request(:post, REALTIME_PUBLISH_URL)
      .to_return(status: status, body: body.to_json, headers: { "Content-Type" => "application/json" })
  end

  def stub_notifier(status: 202, body: { id: SecureRandom.uuid, status: "pending", channels: %w[email] })
    stub_request(:post, NOTIFIER_URL)
      .to_return(status: status, body: body.to_json, headers: { "Content-Type" => "application/json" })
  end
end

module ActiveSupport
  class TestCase
    include ActiveJob::TestHelper
    include ServiceStubs

    parallelize(workers: :number_of_processors)
    fixtures :all
  end
end

module ActionDispatch
  class IntegrationTest
    # Posts a delivery-status webhook the way the notifier does, signature included.
    def post_notifier_webhook(payload, secret: Rails.configuration.x.notifier.webhook_secret, at: Time.current)
      body = payload.to_json
      signature = OpenSSL::HMAC.hexdigest("SHA256", secret, "#{at.to_i}.#{body}")
      post internal_notification_events_path, params: body,
        headers: { "Content-Type" => "application/json", Notifier::SIGNATURE_HEADER => "t=#{at.to_i},v1=#{signature}" }
    end

    def sign_in_as(user, password: "password")
      post session_path, params: { email: user.email, password: password }
      assert_redirected_to root_path
    end
  end
end
