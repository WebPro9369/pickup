class CreateEvents < ActiveRecord::Migration[8.1]
  def change
    create_table :events do |t|
      t.references :organizer, null: false, foreign_key: { to_table: :users }
      t.string :title, null: false
      t.string :sport, null: false
      t.string :location, null: false
      t.text :description
      t.datetime :starts_at, null: false
      # Total number of players, organizer included.
      t.integer :capacity, null: false
      t.datetime :cancelled_at
      t.timestamps
    end
    add_index :events, :starts_at
  end
end
