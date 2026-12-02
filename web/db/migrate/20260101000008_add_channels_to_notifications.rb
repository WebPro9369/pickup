# The notifier can now reach people by push and SMS as well as e-mail, falling
# back from one to the next. Users gain the addresses those channels need, and
# a notification records which channel got through.
#
# A bounce is no longer an outcome of its own: the notifier moves on to the next
# channel, and reports "failed" only when none of them worked.
class AddChannelsToNotifications < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :phone, :string
    add_column :users, :push_token, :string

    add_column :notifications, :delivered_via, :string
    remove_column :notifications, :bounced_at, :datetime

    reversible do |direction|
      direction.up { execute "UPDATE notifications SET status = 'failed', failed_at = COALESCE(failed_at, updated_at) WHERE status = 'bounced'" }
    end
  end
end
