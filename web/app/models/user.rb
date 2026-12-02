class User < ApplicationRecord
  has_secure_password

  has_many :organized_events, class_name: "Event", foreign_key: :organizer_id, inverse_of: :organizer, dependent: :destroy
  has_many :participations, dependent: :destroy
  has_many :events, through: :participations
  has_many :comments, dependent: :destroy
  has_many :notifications, dependent: :destroy

  normalizes :email, with: ->(email) { email.strip.downcase }

  validates :name, presence: true, length: { maximum: 60 }
  validates :email, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :password, length: { minimum: 8 }, allow_nil: true
  # Optional extra ways to reach someone; see Notification::PLANS.
  validates :phone, format: { with: /\A\+[0-9]{7,15}\z/, message: "must be in international format, e.g. +15551230001" }, allow_blank: true
end
