# The notifier now reports what happened after the provider accepted an e-mail.
class AddDeliveryOutcomeToNotifications < ActiveRecord::Migration[8.1]
  def change
    add_column :notifications, :delivered_at, :datetime
    add_column :notifications, :bounced_at, :datetime
  end
end
