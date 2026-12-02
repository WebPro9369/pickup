# Talks to the notifier (services/notifier), which queues, renders and delivers
# notifications by e-mail, push and SMS.
module Notifier
  SIGNATURE_HEADER = "X-Pickup-Signature"
  SIGNATURE_TOLERANCE = 5.minutes

  module_function

  # Asks the notifier to send `template` to `user`. It answers as soon as the
  # notification is stored: { "id" => "<uuid>", "status" => "pending", ... }.
  #
  #   channels        which channels to try, in order (the notifier defaults to e-mail)
  #   fallback_after  how long a channel gets before the next is tried as well
  #   group           notifications in different groups take turns in the queue
  #   digest          { key:, window: } - hold it for up to `window` and send it together
  #                   with this user's other notifications that carry the same key
  #   reference       echoed back in the status webhooks so we can find our record
  def deliver(user:, template:, data: {}, reference: nil, channels: nil, fallback_after: nil, group: nil, digest: nil)
    client.post("/notifications", {
      to: { user_id: user.id, email: user.email, name: user.name, phone: user.phone, push_token: user.push_token }.compact,
      template: template,
      data: data,
      reference: reference,
      channels: channels,
      fallback_after_ms: fallback_after&.in_milliseconds&.to_i,
      group: group,
      digest: digest && { key: digest.fetch(:key), window_ms: digest.fetch(:window).in_milliseconds.to_i }
    }.compact)
  end

  # Checks the signature the notifier puts on its webhooks:
  #
  #   X-Pickup-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
  #
  # The timestamp is part of what is signed, and must be recent, so a captured
  # request can't be replayed later.
  def valid_signature?(header, raw_body, now: Time.current)
    parts = header.to_s.split(",").filter_map { |part| part.split("=", 2).then { |pair| pair if pair.size == 2 } }.to_h
    timestamp = Integer(parts["t"], exception: false)
    return false if timestamp.nil? || parts["v1"].blank?
    return false if (now.to_i - timestamp).abs > SIGNATURE_TOLERANCE

    expected = OpenSSL::HMAC.hexdigest("SHA256", webhook_secret, "#{timestamp}.#{raw_body}")
    ActiveSupport::SecurityUtils.secure_compare(expected, parts["v1"])
  end

  # The notifier runs as several identical instances sharing one queue, so any
  # of them can take a request. We pick one at random; if it is down the job
  # retries and, sooner or later, picks another.
  def client
    ServiceClient.new(
      base_url: Rails.configuration.x.notifier.urls.sample,
      token: Rails.configuration.x.internal_api_token,
      read_timeout: 2
    )
  end

  def webhook_secret
    Rails.configuration.x.notifier.webhook_secret
  end
end
