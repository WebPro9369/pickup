require "net/http"

# Minimal JSON-over-HTTP client for our internal Node services.
#
# Errors are split by what the caller can do about them:
#   * Unavailable - network trouble, timeouts, 429 and 5xx. Trying again later may work.
#   * Rejected    - any other 4xx. The request itself is wrong; retrying won't help.
class ServiceClient
  class Error < StandardError; end
  class Unavailable < Error; end

  class Rejected < Error
    attr_reader :status, :body

    def initialize(message, status:, body:)
      super(message)
      @status = status
      @body = body
    end
  end

  NETWORK_ERRORS = [
    Timeout::Error, SystemCallError, SocketError, EOFError, IOError, OpenSSL::SSL::SSLError, Net::ProtocolError
  ].freeze

  def initialize(base_url:, token:, open_timeout: 1, read_timeout: 3)
    @base_uri = URI(base_url)
    @token = token
    @open_timeout = open_timeout
    @read_timeout = read_timeout
  end

  # POSTs `body` as JSON and returns the parsed JSON response.
  def post(path, body, headers: {})
    request = Net::HTTP::Post.new(path, {
      "Content-Type" => "application/json",
      "Accept" => "application/json",
      "Authorization" => "Bearer #{@token}"
    }.merge(headers))
    request.body = JSON.generate(body)

    handle(perform(request), path)
  end

  private
    def perform(request)
      Net::HTTP.start(
        @base_uri.host, @base_uri.port,
        use_ssl: @base_uri.scheme == "https", open_timeout: @open_timeout, read_timeout: @read_timeout
      ) { |http| http.request(request) }
    rescue *NETWORK_ERRORS => e
      raise Unavailable, "#{@base_uri} is unreachable: #{e.class}: #{e.message}"
    end

    def handle(response, path)
      status = response.code.to_i
      body = parse(response.body)

      case status
      when 200..299 then body
      when 429, 500..599 then raise Unavailable, "#{@base_uri}#{path} answered #{status}"
      else raise Rejected.new("#{@base_uri}#{path} answered #{status}", status: status, body: body)
      end
    end

    def parse(raw)
      raw.present? ? JSON.parse(raw) : {}
    rescue JSON::ParserError
      { "raw" => raw }
    end
end
