require "test_helper"

class EventTest < ActiveSupport::TestCase
  def new_event(**overrides)
    Event.new({
      organizer: users(:sam), title: "Evening badminton", sport: "badminton",
      location: "Sports hall", starts_at: 2.days.from_now, capacity: 4
    }.merge(overrides))
  end

  test "the organizer is the first participant" do
    event = new_event
    event.save!

    assert_equal [ users(:sam) ], event.participants.to_a
    assert_equal 3, event.spots_left
  end

  test "creating an event does not notify the organizer about themselves" do
    assert_no_enqueued_jobs { new_event.save! }
  end

  test "validates its attributes" do
    assert_not new_event(title: "").valid?
    assert_not new_event(sport: "chess").valid?
    assert_not new_event(capacity: 1).valid?
    assert_not new_event(starts_at: 1.hour.ago).valid?
  end

  test "capacity can't drop below the current number of players" do
    event = events(:basketball)

    assert_not event.update(capacity: 1)
    assert event.update(capacity: 2)
  end

  test "an old event can still be edited without moving its start time" do
    assert events(:past).update(description: "Great game, everyone.")
  end

  test "spots_left and full?" do
    assert_equal 8, events(:basketball).spots_left
    assert_not events(:basketball).full?
    assert events(:tennis).full?
  end

  test "joinable? is false for cancelled and started events" do
    assert events(:basketball).joinable?
    assert_not events(:cancelled).joinable?
    assert_not events(:past).joinable?
  end

  test "upcoming lists future events, soonest first" do
    assert_equal [ events(:cancelled), events(:basketball), events(:tennis) ], Event.upcoming.to_a
  end

  test "cancel! notifies the other participants and broadcasts" do
    event = events(:basketball)

    assert_enqueued_with(job: RealtimePublishJob, args: [ "event:#{event.id}", "event.cancelled", { event_id: event.id } ]) do
      assert_difference -> { Notification.count }, 1 do
        event.cancel!
      end
    end

    assert event.reload.cancelled?
    notification = Notification.order(:id).last
    assert_equal [ users(:leo), "event_cancelled", "pending" ], [ notification.user, notification.template, notification.status ]
    assert_equal event.title, notification.data["event_title"]
    assert_enqueued_with(job: DeliverNotificationJob, args: [ notification.id ])
  end

  test "cancel! does nothing the second time" do
    assert_no_enqueued_jobs { events(:cancelled).cancel! }
  end
end
