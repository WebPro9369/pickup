require "test_helper"

class ParticipationTest < ActiveSupport::TestCase
  test "a user can join an event with room" do
    participation = events(:basketball).participations.new(user: users(:sam))

    assert participation.save
    assert_equal 7, events(:basketball).spots_left
  end

  test "a user can't join twice" do
    participation = events(:basketball).participations.new(user: users(:leo))

    assert_not participation.save
    assert_includes participation.errors.full_messages.to_sentence, "already in this event"
  end

  test "the database also rejects duplicates" do
    duplicate = events(:basketball).participations.new(user: users(:leo))

    assert_raises(ActiveRecord::RecordNotUnique) { duplicate.save!(validate: false) }
  end

  test "a full event can't be joined" do
    participation = events(:tennis).participations.new(user: users(:priya))

    assert_not participation.save
    assert_equal [ "This event is full" ], participation.errors.full_messages
  end

  test "cancelled and started events can't be joined" do
    assert_not events(:cancelled).participations.new(user: users(:sam)).save
    assert_not events(:past).participations.new(user: users(:sam)).save
  end

  test "joining notifies the organizer and broadcasts the roster" do
    event = events(:basketball)

    event.participations.create!(user: users(:sam))

    notification = Notification.order(:id).last
    assert_equal [ users(:maya), "participant_joined" ], [ notification.user, notification.template ]
    assert_equal event.notification_data.merge(participant_name: "Sam"), notification.data.symbolize_keys
    assert_enqueued_with(job: DeliverNotificationJob, args: [ notification.id ])
    assert_enqueued_with(
      job: RealtimePublishJob,
      args: [ "event:#{event.id}", "roster.changed", { event_id: event.id, participants_count: 3, spots_left: 7 } ]
    )
  end

  test "leaving notifies the organizer and broadcasts the roster" do
    event = events(:basketball)

    participations(:leo_basketball).destroy!

    notification = Notification.order(:id).last
    assert_equal [ users(:maya), "participant_left" ], [ notification.user, notification.template ]
    assert_equal "Leo", notification.data["participant_name"]
    assert_enqueued_with(job: DeliverNotificationJob, args: [ notification.id ])
    assert_enqueued_with(
      job: RealtimePublishJob,
      args: [ "event:#{event.id}", "roster.changed", { event_id: event.id, participants_count: 1, spots_left: 9 } ]
    )
  end

  test "the organizer can't leave their own event" do
    participation = participations(:maya_basketball)

    assert_not participation.destroy
    assert Participation.exists?(participation.id)
  end
end
