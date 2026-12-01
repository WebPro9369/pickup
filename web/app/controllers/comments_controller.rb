class CommentsController < ApplicationController
  before_action :require_login

  def create
    event = Event.find(params[:event_id])
    comment = event.comments.new(params.expect(comment: [ :body ]).merge(user: current_user))

    if comment.save
      redirect_to event_path(event, anchor: "comment-#{comment.id}")
    else
      redirect_to event, alert: comment.errors.full_messages.to_sentence
    end
  end
end
