require "test_helper"

class CommentTest < ActiveSupport::TestCase
  test "requires a body" do
    assert_not Comment.new(event: events(:basketball), user: users(:leo), body: " ").valid?
  end

  test "posting broadcasts the comment to the event channel" do
    comment = events(:basketball).comments.create!(user: users(:leo), body: "Running 10 minutes late")

    assert_enqueued_with(
      job: RealtimePublishJob,
      args: [ "event:#{events(:basketball).id}", "comment.created", comment.as_realtime_payload ]
    )
    assert_equal({ id: users(:leo).id, name: "Leo" }, comment.as_realtime_payload[:author])
  end

  test "posting notifies every participant except the author" do
    events(:basketball).participations.create!(user: users(:sam))
    clear_enqueued_jobs

    events(:basketball).comments.create!(user: users(:leo), body: "Who has a pump?")

    recipients = enqueued_jobs
      .select { |job| job["job_class"] == "DeliverNotificationJob" }
      .map { |job| job["arguments"].first }
    assert_equal [ users(:maya).id, users(:sam).id ].sort, recipients.sort
  end
end
