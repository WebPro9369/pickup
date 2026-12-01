require "test_helper"

class RealtimeTokensTest < ActionDispatch::IntegrationTest
  test "a signed-in user gets a fresh token for themselves" do
    sign_in_as users(:leo)

    get realtime_token_path

    assert_response :success
    assert_equal "no-store", response.headers["Cache-Control"]
    payload, = JWT.decode(response.parsed_body["token"], Rails.configuration.x.realtime.jwt_secret, true, algorithm: "HS256")
    assert_equal users(:leo).id.to_s, payload["sub"]
  end

  test "visitors get nothing" do
    get realtime_token_path

    assert_response :unauthorized
  end
end
