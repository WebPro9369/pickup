class Participation < ApplicationRecord
  belongs_to :event
  belongs_to :user

  validates :user_id, uniqueness: { scope: :event_id, message: "is already in this event" }
  validate :event_is_joinable, on: :create
  validate :event_has_room, on: :create

  before_destroy :organizer_stays

  after_create_commit :announce_join
  after_destroy_commit :announce_leave

  def organizer?
    event.organizer_id == user_id
  end

  private
    def event_is_joinable
      return if event.nil? || event.joinable?

      errors.add(:base, event.cancelled? ? "This event was cancelled" : "This event has already started")
    end

    def event_has_room
      return if event.nil?

      errors.add(:base, "This event is full") if event.participations.count >= event.capacity
    end

    def organizer_stays
      return unless organizer?
      # Allowed when the whole event (or the organizer's account) is going away.
      return if destroyed_by_association

      errors.add(:base, "The organizer can't leave their own event")
      throw :abort
    end

    def announce_join
      return if organizer?

      Notification.deliver_later(
        user_id: event.organizer_id, template: "participant_joined",
        data: event.notification_data.merge(participant_name: user.name)
      )
      publish_roster_change
    end

    def announce_leave
      # Nothing to announce when the event itself is being deleted.
      return if destroyed_by_association

      Notification.deliver_later(
        user_id: event.organizer_id, template: "participant_left",
        data: event.notification_data.merge(participant_name: user.name)
      )
      publish_roster_change
    end

    def publish_roster_change
      RealtimePublishJob.perform_later(
        event.realtime_channel, "roster.changed",
        { event_id: event_id, participants_count: event.participations.count, spots_left: event.spots_left }
      )
    end
end
