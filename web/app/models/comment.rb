class Comment < ApplicationRecord
  belongs_to :event
  belongs_to :user

  validates :body, presence: true, length: { maximum: 2000 }

  after_create_commit :announce

  def as_realtime_payload
    {
      id: id,
      event_id: event_id,
      body: body,
      author: { id: user_id, name: user.name },
      created_at: created_at.iso8601
    }
  end

  private
    def announce
      RealtimePublishJob.perform_later(event.realtime_channel, "comment.created", as_realtime_payload)

      event.participants.where.not(id: user_id).find_each do |participant|
        Notification.deliver_later(
          user_id: participant.id, template: "comment_created",
          data: event.notification_data.merge(author_name: user.name, excerpt: body.truncate(140))
        )
      end
    end
end
