# Lets an open page swap its realtime token for a fresh one before it expires.
class RealtimeTokensController < ApplicationController
  def show
    return head :unauthorized unless signed_in?

    response.headers["Cache-Control"] = "no-store"
    render json: { token: Realtime.token_for(current_user) }
  end
end
