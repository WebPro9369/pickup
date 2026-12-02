# Demo data for development. Safe to run more than once.
# Every account's password is "password".

# Some people can also be reached by push or text message, some only by e-mail:
# enough variety to see the notifier fall back from one channel to the next.
phones = { "Maya" => "+15551230001", "Leo" => "+15551230002", "Priya" => "+15551230004", "Diego" => "+15551230007" }
with_the_app = %w[Maya Sam Priya Aiko]

people = %w[Maya Leo Sam Priya Jonas Aiko Diego Noor].map do |name|
  User.find_or_create_by!(email: "#{name.downcase}@example.com") do |user|
    user.name = name
    user.password = "password"
    user.phone = phones[name]
    user.push_token = "device-token-#{name.downcase}" if with_the_app.include?(name)
  end
end
maya, leo, sam, priya, jonas, aiko, diego, noor = people

def seed_event(organizer:, players: [], comments: [], **attributes)
  event = Event.find_or_initialize_by(title: attributes.fetch(:title))
  return event if event.persisted?

  event.update!(organizer: organizer, **attributes)
  players.each { |player| event.participations.create!(user: player) }
  comments.each { |author, body| event.comments.create!(user: author, body: body) }
  event
end

next_sunday = Time.current.next_occurring(:sunday).change(hour: 10)

seed_event(
  organizer: maya, title: "Sunday morning basketball", sport: "basketball",
  location: "Riverside Park, court 2", starts_at: next_sunday, capacity: 10,
  description: "Full court 5v5. All levels welcome, bring water.",
  players: [ leo, sam, priya ],
  comments: [ [ leo, "I can bring a ball." ], [ maya, "Great - I'll bring bibs." ] ]
)

seed_event(
  organizer: jonas, title: "5-a-side after work", sport: "football",
  location: "Sportpark Nord, pitch B", starts_at: 3.days.from_now.change(hour: 18, min: 30), capacity: 10,
  description: "Indoor shoes only. Pitch is booked for 90 minutes.",
  players: [ diego, noor, aiko, sam, leo, priya, maya ]
)

# A full event - handy for seeing what happens when there is no room left.
seed_event(
  organizer: aiko, title: "Doubles tennis", sport: "tennis",
  location: "City Tennis Club", starts_at: 5.days.from_now.change(hour: 17), capacity: 4,
  players: [ noor, diego, jonas ],
  comments: [ [ noor, "Clay or hard court?" ] ]
)

seed_event(
  organizer: priya, title: "Easy 8k along the canal", sport: "running",
  location: "Canal bridge, east side", starts_at: 1.day.from_now.change(hour: 7), capacity: 20,
  description: "Conversational pace, roughly 6:00/km."
)

puts "Seeded #{User.count} users and #{Event.count} events. Sign in as maya@example.com / password."
