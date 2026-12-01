class Event < ApplicationRecord
  SPORTS = %w[basketball football volleyball tennis badminton running other].freeze

  belongs_to :organizer, class_name: "User", inverse_of: :organized_events
  has_many :participations, dependent: :destroy
  has_many :participants, through: :participations, source: :user
  has_many :comments, dependent: :destroy

  validates :title, presence: true, length: { maximum: 120 }
  validates :location, presence: true, length: { maximum: 200 }
  validates :sport, inclusion: { in: SPORTS }
  validates :starts_at, presence: true
  # Capacity is the total number of players, organizer included.
  validates :capacity, numericality: { only_integer: true, greater_than_or_equal_to: 2, less_than_or_equal_to: 100 }
  validate :starts_in_the_future, if: :will_save_change_to_starts_at?
  validate :capacity_covers_current_participants, if: -> { persisted? && will_save_change_to_capacity? }

  after_create :add_organizer_as_participant

  scope :upcoming, -> { where(starts_at: Time.current..).order(:starts_at) }

  def spots_left
    [ capacity - participations.count, 0 ].max
  end

  def full?
    spots_left.zero?
  end

  def cancelled?
    cancelled_at.present?
  end

  def started?
    starts_at <= Time.current
  end

  def joinable?
    !cancelled? && !started?
  end

  def participant?(user)
    user.present? && participations.exists?(user_id: user.id)
  end

  def organized_by?(user)
    user.present? && organizer_id == user.id
  end

  def realtime_channel
    "event:#{id}"
  end

  # Cancels the event and tells everyone who was going.
  def cancel!
    return if cancelled?

    update!(cancelled_at: Time.current)

    participants.where.not(id: organizer_id).find_each do |participant|
      Notification.deliver_later(user_id: participant.id, template: "event_cancelled", data: notification_data)
    end
    RealtimePublishJob.perform_later(realtime_channel, "event.cancelled", { event_id: id })
  end

  def notification_data
    { event_id: id, event_title: title, starts_at: starts_at.iso8601 }
  end

  private
    def starts_in_the_future
      errors.add(:starts_at, "must be in the future") if starts_at.present? && starts_at <= Time.current
    end

    def capacity_covers_current_participants
      return unless capacity.is_a?(Integer)

      errors.add(:capacity, "can't be lower than the number of players already in") if capacity < participations.count
    end

    def add_organizer_as_participant
      participations.create!(user: organizer)
    end
end
