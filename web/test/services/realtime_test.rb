require "test_helper"

class RealtimeTest < ActiveSupport::TestCase
  test "publish posts the message to the gateway" do
    request = stub_realtime.with(
      body: { channel: "event:1", event: "roster.changed", data: { spots_left: 2 } }.to_json,
      headers: { "Authorization" => "Bearer dev-internal-token" }
    )

    assert_equal({ "delivered" => 1 }, Realtime.publish(channel: "event:1", event: "roster.changed", data: { spots_left: 2 }))
    assert_requested request
  end

  test "token_for issues a short-lived HS256 token identifying the user" do
    token = Realtime.token_for(users(:maya))

    payload, header = JWT.decode(token, Rails.configuration.x.realtime.jwt_secret, true, algorithm: "HS256")
    assert_equal "HS256", header["alg"]
    assert_equal users(:maya).id.to_s, payload["sub"]
    assert_in_delta 1.hour.from_now.to_i, payload["exp"], 5
  end
end
