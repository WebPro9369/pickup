require "test_helper"

class EventsTest < ActionDispatch::IntegrationTest
  test "anyone can browse upcoming events" do
    get root_path

    assert_response :success
    assert_select "h2", "Sunday morning basketball"
    assert_select ".badge", "Need 8 more players"
    assert_select "h2", text: "Last week's volleyball", count: 0
  end

  test "anyone can read an event and its discussion" do
    get event_path(events(:basketball))

    assert_response :success
    assert_select "#roster li", 2
    assert_select "#comments .comment", 1
    assert_select "#event[data-realtime-token]", 0
  end

  test "signed-in visitors get what they need to connect to the realtime service" do
    sign_in_as users(:leo)
    get event_path(events(:basketball))

    assert_select "#event[data-realtime-token][data-realtime-url='ws://localhost:4001']"
    assert_select "#event[data-channel='event:#{events(:basketball).id}']"
  end

  test "posting an event" do
    sign_in_as users(:sam)

    assert_difference -> { Event.count }, 1 do
      post events_path, params: { event: {
        title: "Beach volleyball", sport: "volleyball", location: "Beach court",
        starts_at: 2.days.from_now, capacity: 8, description: "Bring sunscreen"
      } }
    end

    event = Event.order(:created_at).last
    assert_redirected_to event
    assert_equal users(:sam), event.organizer
    assert_equal [ users(:sam) ], event.participants.to_a
  end

  test "posting an invalid event re-renders the form" do
    sign_in_as users(:sam)

    post events_path, params: { event: { title: "", sport: "volleyball", location: "", starts_at: "", capacity: 1 } }

    assert_response :unprocessable_entity
    assert_select ".errors li", minimum: 3
  end

  test "only the organizer can edit or cancel" do
    sign_in_as users(:leo)

    patch event_path(events(:basketball)), params: { event: { title: "Hijacked" } }
    assert_response :not_found

    post cancel_event_path(events(:basketball))
    assert_response :not_found
    assert_not events(:basketball).reload.cancelled?
  end

  test "the organizer can edit and cancel" do
    sign_in_as users(:maya)

    patch event_path(events(:basketball)), params: { event: { capacity: 12 } }
    assert_redirected_to events(:basketball)
    assert_equal 12, events(:basketball).reload.capacity

    post cancel_event_path(events(:basketball))
    assert_redirected_to events(:basketball)
    assert events(:basketball).reload.cancelled?
  end

  test "the roster fragment renders without the layout" do
    get roster_event_path(events(:basketball))

    assert_response :success
    assert_no_match(/<html/, response.body)
    assert_select "li", 2
  end
end
