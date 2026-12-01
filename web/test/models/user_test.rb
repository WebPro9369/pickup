require "test_helper"

class UserTest < ActiveSupport::TestCase
  test "normalizes e-mail" do
    user = User.create!(name: "Noor", email: "  Noor@Example.COM ", password: "password")

    assert_equal "noor@example.com", user.email
  end

  test "requires a unique, well-formed e-mail" do
    assert_not User.new(name: "Dup", email: users(:maya).email, password: "password").valid?
    assert_not User.new(name: "Bad", email: "nope", password: "password").valid?
  end

  test "requires a password of at least 8 characters" do
    assert_not User.new(name: "Short", email: "short@example.com", password: "1234567").valid?
  end

  test "authenticates with the right password only" do
    assert_equal users(:maya), User.authenticate_by(email: "maya@example.com", password: "password")
    assert_nil User.authenticate_by(email: "maya@example.com", password: "wrong")
  end
end
