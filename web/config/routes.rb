Rails.application.routes.draw do
  root "events#index"

  resource :session, only: %i[new create destroy]
  resources :users, only: %i[new create]
  resource :realtime_token, only: :show

  resources :events, except: :destroy do
    member do
      post :cancel
      get :roster
    end
    resource :participation, only: %i[create destroy]
    resources :comments, only: %i[index create]
  end

  # Called by our own services, not by browsers.
  namespace :internal do
    resources :notification_events, only: :create
  end

  get "up" => "rails/health#show", as: :rails_health_check
end
