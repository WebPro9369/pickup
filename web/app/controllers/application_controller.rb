class ApplicationController < ActionController::Base
  helper_method :current_user, :signed_in?

  private
    def current_user
      @current_user ||= User.find_by(id: session[:user_id]) if session[:user_id]
    end

    def signed_in?
      current_user.present?
    end

    def require_login
      return if signed_in?

      redirect_to new_session_path, alert: "Please sign in first."
    end

    def sign_in(user)
      reset_session
      session[:user_id] = user.id
    end
end
