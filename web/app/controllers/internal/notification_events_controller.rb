module Internal
  # Receives delivery-status webhooks from the notifier service.
  #
  # The notifier retries anything that is not a 2xx, so we answer 204 for every
  # event we have understood - including ones that need no action - and keep
  # error statuses for requests that might succeed if sent again.
  class NotificationEventsController < ActionController::API
    before_action :verify_signature

    # The body is read as signed, byte for byte, rather than through `params`.
    def create
      event = JSON.parse(request.raw_post)
      return head :bad_request unless event.is_a?(Hash) && event["notification"].is_a?(Hash)

      details = event["notification"]
      notification = Notification.find_by(id: details["reference"])

      # A reference we don't know (or none at all) isn't going to appear later.
      # The event type says what happened ("notification.delivered"). The status inside
      # is the notification's overall state at that moment, which is not the same thing.
      notification&.record_outcome!(
        status: event["type"].to_s.delete_prefix("notification."),
        at: Time.zone.parse(event["occurred_at"].to_s) || Time.current,
        sent_at: Time.zone.parse(details["sent_at"].to_s),
        via: details["delivered_via"],
        error: details["last_error"]
      )

      head :no_content
    rescue JSON::ParserError
      head :bad_request
    end

    private
      def verify_signature
        return if Notifier.valid_signature?(request.headers[Notifier::SIGNATURE_HEADER], request.raw_post)

        head :unauthorized
      end
  end
end
