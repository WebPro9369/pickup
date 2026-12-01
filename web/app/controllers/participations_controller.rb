class ParticipationsController < ApplicationController
  before_action :require_login
  before_action :set_event

  def create
    participation = @event.participations.new(user: current_user)

    if participation.save
      redirect_to @event, notice: "You're in!"
    else
      redirect_to @event, alert: participation.errors.full_messages.to_sentence
    end
  end

  def destroy
    participation = @event.participations.find_by(user: current_user)

    if participation.nil?
      redirect_to @event, alert: "You're not in this event."
    elsif participation.destroy
      redirect_to @event, notice: "You've left the event."
    else
      redirect_to @event, alert: participation.errors.full_messages.to_sentence
    end
  end

  private
    def set_event
      @event = Event.find(params[:event_id])
    end
end
