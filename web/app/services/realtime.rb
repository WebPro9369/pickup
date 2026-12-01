# Talks to the realtime gateway (services/realtime), which fans messages out to
# browsers over WebSockets.
module Realtime
  TOKEN_TTL = 1.hour

  module_function

  # Sends `event` with `data` to everyone subscribed to `channel`.
  def publish(channel:, event:, data: {})
    client.post("/publish", { channel: channel, event: event, data: data })
  end

  # Short-lived token a browser presents when opening its WebSocket.
  def token_for(user, now: Time.current)
    JWT.encode({ sub: user.id.to_s, name: user.name, exp: (now + TOKEN_TTL).to_i }, config.jwt_secret, "HS256")
  end

  def public_url
    config.public_url
  end

  def client
    ServiceClient.new(base_url: config.url, token: Rails.configuration.x.internal_api_token)
  end

  def config
    Rails.configuration.x.realtime
  end
end
