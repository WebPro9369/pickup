# Where the Node services live and the secrets shared with them.
# The defaults match services/*/src/config.ts so local development needs no setup.
Rails.application.configure do
  # Server-to-server base URL of the realtime gateway (Rails -> Node).
  config.x.realtime.url = ENV.fetch("REALTIME_URL", "http://localhost:4001")
  # URL browsers use to open a WebSocket to the realtime gateway.
  config.x.realtime.public_url = ENV.fetch("REALTIME_PUBLIC_URL", "ws://localhost:4001")
  # Signs the tokens browsers present to the realtime gateway.
  config.x.realtime.jwt_secret = ENV.fetch("REALTIME_JWT_SECRET", "dev-realtime-jwt-secret")

  # Every notifier instance. They share one queue, so a request can go to any of them.
  config.x.notifier.urls = ENV.fetch("NOTIFIER_URLS", "http://localhost:4002,http://localhost:4003").split(",").map(&:strip)
  # Comments on one event are held this long and sent to each person as a single digest.
  config.x.notifier.comment_digest_window = ENV.fetch("COMMENT_DIGEST_SECONDS", 60).to_i.seconds
  # Verifies the signature on the notifier's delivery-status webhooks.
  config.x.notifier.webhook_secret = ENV.fetch("NOTIFIER_WEBHOOK_SECRET", "dev-notifier-webhook-secret")

  # Bearer token for server-to-server calls, in both directions.
  config.x.internal_api_token = ENV.fetch("INTERNAL_API_TOKEN", "dev-internal-token")
end
