# Pushes a message to browsers through the realtime gateway.
#
# Live updates are a nicety: the page is correct after a reload either way, so
# we try a few times and then give up quietly.
class RealtimePublishJob < ApplicationJob
  queue_as :default

  retry_on ServiceClient::Unavailable, wait: 2.seconds, attempts: 3 do |job, error|
    Rails.logger.warn("[realtime] gave up publishing #{job.arguments.first(2).inspect}: #{error.message}")
  end
  discard_on ServiceClient::Rejected

  def perform(channel, event, data = {})
    Realtime.publish(channel: channel, event: event, data: data)
  end
end
