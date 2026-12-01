# Asks the notifier to e-mail one user.
class DeliverNotificationJob < ApplicationJob
  queue_as :default

  retry_on ServiceClient::Unavailable, wait: :polynomially_longer, attempts: 5
  discard_on ServiceClient::Rejected
  discard_on ActiveRecord::RecordNotFound

  def perform(user_id, template, data = {})
    Notifier.deliver(user: User.find(user_id), template: template, data: data)
  end
end
