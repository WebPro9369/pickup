require "test_helper"

class ServiceClientTest < ActiveSupport::TestCase
  URL = "http://service.test/things"

  setup do
    @client = ServiceClient.new(base_url: "http://service.test", token: "secret")
  end

  test "posts JSON with a bearer token and parses the response" do
    stub_request(:post, URL)
      .with(body: { name: "ball" }.to_json, headers: { "Authorization" => "Bearer secret", "Content-Type" => "application/json" })
      .to_return(status: 201, body: { id: 7 }.to_json)

    assert_equal({ "id" => 7 }, @client.post("/things", { name: "ball" }))
  end

  test "tolerates an empty response body" do
    stub_request(:post, URL).to_return(status: 204, body: "")

    assert_equal({}, @client.post("/things", {}))
  end

  test "5xx and 429 responses are Unavailable" do
    [ 500, 502, 503, 429 ].each do |status|
      stub_request(:post, URL).to_return(status: status, body: "oops")

      assert_raises(ServiceClient::Unavailable) { @client.post("/things", {}) }
    end
  end

  test "timeouts and refused connections are Unavailable" do
    stub_request(:post, URL).to_timeout
    assert_raises(ServiceClient::Unavailable) { @client.post("/things", {}) }

    stub_request(:post, URL).to_raise(Errno::ECONNREFUSED)
    assert_raises(ServiceClient::Unavailable) { @client.post("/things", {}) }
  end

  test "other 4xx responses are Rejected and expose the details" do
    stub_request(:post, URL).to_return(status: 422, body: { error: "unknown_template" }.to_json)

    error = assert_raises(ServiceClient::Rejected) { @client.post("/things", {}) }
    assert_equal 422, error.status
    assert_equal({ "error" => "unknown_template" }, error.body)
  end
end
