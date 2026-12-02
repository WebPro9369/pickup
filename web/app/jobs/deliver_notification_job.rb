# Hands one Notification to the notifier service.
#
# "Delivered" here means the notifier accepted it into its queue. Whether it
# actually reached the user, and on which channel, arrives later by webhook.
class DeliverNotificationJob < ApplicationJob
  queue_as :default

  retry_on ServiceClient::Unavailable, wait: :polynomially_longer, attempts: 5
  discard_on ActiveRecord::RecordNotFound

  def perform(notification_id)
    notification = Notification.find(notification_id)
    return unless notification.pending?

    response = Notifier.deliver(
      user: notification.user, template: notification.template, data: notification.data,
      reference: notification.id.to_s, group: notification.group, digest: notification.digest, **notification.plan
    )
    notification.accepted!(response.fetch("id"))
  rescue ServiceClient::Rejected => e
    notification.rejected!(e.body["message"] || e.message)
  end
end
