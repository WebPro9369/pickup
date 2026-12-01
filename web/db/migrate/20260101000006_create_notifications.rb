class CreateNotifications < ActiveRecord::Migration[8.1]
  def change
    create_table :notifications do |t|
      t.references :user, null: false, foreign_key: true
      t.string :template, null: false
      t.jsonb :data, null: false, default: {}
      # pending -> accepted -> sent | failed, or pending -> rejected. See Notification.
      t.string :status, null: false, default: "pending"
      # The notifier's id for this notification, once it has accepted it.
      t.string :notifier_id
      t.string :last_error
      t.datetime :accepted_at
      t.datetime :sent_at
      t.datetime :failed_at
      t.timestamps
    end
    add_index :notifications, :notifier_id, unique: true
    add_index :notifications, [ :status, :created_at ]
  end
end
