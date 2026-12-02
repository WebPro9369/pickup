# Hands one Notification to the notifier service.
#
# "Delivered" here means the notifier accepted it into its queue. Whether the
# e-mail was actually sent arrives later, by webhook.
class DeliverNotificationJob < ApplicationJob
  queue_as :default

  retry_on ServiceClient::Unavailable, wait: :polynomially_longer, attempts: 5
  discard_on ActiveRecord::RecordNotFound

  def perform(notification_id)
    notification = Notification.find(notification_id)
    return unless notification.pending?

    response = Notifier.deliver(
      user: notification.user, template: notification.template, data: notification.data,
      reference: notification.id.to_s
    )
    notification.accepted!(response.fetch("id"))
  rescue ServiceClient::Rejected => e
    notification.rejected!(e.body["message"] || e.message)
  end
end
