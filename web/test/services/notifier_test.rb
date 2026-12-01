require "test_helper"

class NotifierTest < ActiveSupport::TestCase
  test "deliver posts the recipient, template and data" do
    maya = users(:maya)
    request = stub_notifier.with(
      body: {
        to: { user_id: maya.id, email: "maya@example.com", name: "Maya" },
        template: "participant_joined",
        data: { participant_name: "Sam" }
      }.to_json,
      headers: { "Authorization" => "Bearer dev-internal-token" }
    )

    response = Notifier.deliver(user: maya, template: "participant_joined", data: { participant_name: "Sam" })

    assert_equal "sent", response["status"]
    assert_requested request
  end
end
