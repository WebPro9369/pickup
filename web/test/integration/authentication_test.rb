require "test_helper"

class AuthenticationTest < ActionDispatch::IntegrationTest
  test "signing up signs you in" do
    assert_difference -> { User.count }, 1 do
      post users_path, params: { user: { name: "Noor", email: "noor@example.com", password: "password" } }
    end

    follow_redirect!
    assert_select "nav", /Noor/
  end

  test "signing up with bad details shows the errors" do
    assert_no_difference -> { User.count } do
      post users_path, params: { user: { name: "", email: "maya@example.com", password: "short" } }
    end

    assert_response :unprocessable_entity
    assert_select ".errors li", minimum: 3
  end

  test "signing in and out" do
    sign_in_as users(:maya)
    follow_redirect!
    assert_select "nav", /Maya/

    delete session_path
    follow_redirect!
    assert_select "nav a", "Sign in"
  end

  test "a wrong password is rejected" do
    post session_path, params: { email: "maya@example.com", password: "wrong" }

    assert_response :unprocessable_entity
    assert_select ".flash-alert", /Wrong e-mail or password/
  end

  test "members-only pages redirect to sign in" do
    get new_event_path
    assert_redirected_to new_session_path

    post event_participation_path(events(:basketball))
    assert_redirected_to new_session_path

    post event_comments_path(events(:basketball)), params: { comment: { body: "hi" } }
    assert_redirected_to new_session_path
  end
end
