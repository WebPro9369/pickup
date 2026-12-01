# Talks to the notifier (services/notifier), which renders and sends e-mails.
module Notifier
  module_function

  # Asks the notifier to send `template` to `user`. Returns the notifier's
  # response, e.g. { "id" => "...", "status" => "sent" }.
  def deliver(user:, template:, data: {})
    client.post("/notifications", {
      to: { user_id: user.id, email: user.email, name: user.name },
      template: template,
      data: data
    })
  end

  def client
    ServiceClient.new(
      base_url: Rails.configuration.x.notifier.url,
      token: Rails.configuration.x.internal_api_token,
      read_timeout: 2
    )
  end
end
