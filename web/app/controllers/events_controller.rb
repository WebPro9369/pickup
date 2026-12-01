class EventsController < ApplicationController
  before_action :require_login, except: %i[index show roster]
  before_action :set_event, only: %i[show roster]
  before_action :set_own_event, only: %i[edit update cancel]

  def index
    @events = Event.upcoming.includes(:organizer, :participations)
  end

  def show
    @comments = @event.comments.includes(:user).order(:created_at)
    @comment = Comment.new
  end

  # HTML fragment the event page re-fetches when the roster changes.
  def roster
    render partial: "events/roster", locals: { event: @event }
  end

  def new
    @event = Event.new(starts_at: 2.days.from_now.beginning_of_hour, capacity: 10, sport: Event::SPORTS.first)
  end

  def create
    @event = current_user.organized_events.new(event_params)

    if @event.save
      redirect_to @event, notice: "Your event is live."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    if @event.update(event_params)
      redirect_to @event, notice: "Event updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def cancel
    @event.cancel!
    redirect_to @event, notice: "Event cancelled."
  end

  private
    def set_event
      @event = Event.find(params[:id])
    end

    def set_own_event
      @event = current_user.organized_events.find(params[:id])
    end

    def event_params
      params.expect(event: %i[title sport location description starts_at capacity])
    end
end
