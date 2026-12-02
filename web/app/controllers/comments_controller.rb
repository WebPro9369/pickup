class CommentsController < ApplicationController
  before_action :require_login, only: :create
  before_action :set_event

  # HTML fragment the event page re-fetches when it may have missed live updates.
  def index
    render partial: "events/comment", collection: @event.comments.includes(:user).order(:created_at)
  end

  def create
    comment = @event.comments.new(params.expect(comment: [ :body ]).merge(user: current_user))

    if comment.save
      redirect_to event_path(@event, anchor: "comment-#{comment.id}")
    else
      redirect_to @event, alert: comment.errors.full_messages.to_sentence
    end
  end

  private
    def set_event
      @event = Event.find(params[:event_id])
    end
end
