require "test_helper"

class ParticipationsTest < ActionDispatch::IntegrationTest
  test "joining and leaving an event" do
    sign_in_as users(:sam)
    event = events(:basketball)

    assert_difference -> { event.participations.count }, 1 do
      post event_participation_path(event)
    end
    follow_redirect!
    assert_select ".flash-notice", "You're in!"
    assert_select "#roster li", 3

    assert_difference -> { event.participations.count }, -1 do
      delete event_participation_path(event)
    end
  end

  test "joining a full event is refused" do
    sign_in_as users(:priya)

    assert_no_difference -> { Participation.count } do
      post event_participation_path(events(:tennis))
    end
    follow_redirect!
    assert_select ".flash-alert", "This event is full"
  end

  test "joining twice is refused" do
    sign_in_as users(:leo)

    assert_no_difference -> { Participation.count } do
      post event_participation_path(events(:basketball))
    end
  end

  test "the organizer can't leave" do
    sign_in_as users(:maya)

    assert_no_difference -> { Participation.count } do
      delete event_participation_path(events(:basketball))
    end
    follow_redirect!
    assert_select ".flash-alert", /organizer can't leave/
  end

  test "leaving an event you never joined is a no-op" do
    sign_in_as users(:priya)

    delete event_participation_path(events(:basketball))

    assert_redirected_to events(:basketball)
  end

  test "joining end to end reaches both Node services" do
    notifier = stub_notifier
    realtime = stub_realtime
    sign_in_as users(:sam)

    perform_enqueued_jobs do
      post event_participation_path(events(:basketball))
    end

    assert_requested notifier.with { |request| JSON.parse(request.body)["template"] == "participant_joined" }
    assert Notification.order(:id).last.accepted?
    assert_requested realtime.with { |request| JSON.parse(request.body)["event"] == "roster.changed" }
  end
end
