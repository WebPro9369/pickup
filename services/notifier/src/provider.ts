export interface Email {
  to: string;
  subject: string;
  body: string;
  /** Our own id for the message. The provider lets us search by it later. */
  reference: string;
}

export type ProviderMessageStatus = "accepted" | "delivered" | "bounced";

export interface ProviderMessage {
  id: string;
  status: ProviderMessageStatus;
  bounceReason: string | null;
  settledAt: string | null;
}

/**
 * Why a send did not produce an accepted message - classified by what we may
 * safely do next, which is all the worker cares about.
 *
 *   temporary     nothing was accepted; trying again later may work        (503, refused connection)
 *   rate_limited  nothing was accepted; we are sending too fast            (429, with how long to wait)
 *   permanent     nothing was accepted and never will be; do not retry     (422 and friends)
 *   unknown       we cannot tell whether it was accepted                   (timeout, connection lost mid-flight)
 *
 * `unknown` is the dangerous one: retrying might send the e-mail twice, not
 * retrying might send it never. The only safe move is to ask the provider.
 */
export type FailureKind = "temporary" | "rate_limited" | "permanent" | "unknown";

export class ProviderError extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs: number | undefined;

  constructor(kind: FailureKind, message: string, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The e-mail provider as the notifier sees it. */
export interface EmailProvider {
  /** Hands an e-mail over. Resolves with the provider's message id once it is accepted - which is not yet delivered. */
  send(email: Email, signal?: AbortSignal): Promise<{ id: string }>;
  /** Current state of one message; null if the provider does not know the id. */
  get(id: string, signal?: AbortSignal): Promise<ProviderMessage | null>;
  /** Messages sent with `reference`. Eventually consistent: a very recent message may be missing. */
  search(reference: string, signal?: AbortSignal): Promise<ProviderMessage[]>;
}

// Network failures that happen before a single byte of the request was sent.
const NEVER_LEFT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

interface WireMessage {
  id: string;
  status: ProviderMessageStatus;
  bounce_reason: string | null;
  settled_at: string | null;
}

const fromWire = (message: WireMessage): ProviderMessage => ({
  id: message.id,
  status: message.status,
  bounceReason: message.bounce_reason,
  settledAt: message.settled_at,
});

/** HTTP client for the provider (locally: services/mailroom). */
export class MailroomClient implements EmailProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly lookupTimeoutMs: number;
  private readonly request: typeof fetch;

  constructor(options: { url: string; apiKey: string; lookupTimeoutMs: number }, request: typeof fetch = fetch) {
    this.baseUrl = options.url.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.lookupTimeoutMs = options.lookupTimeoutMs;
    this.request = request;
  }

  async send(email: Email, signal?: AbortSignal): Promise<{ id: string }> {
    let response: Response;
    try {
      response = await this.request(`${this.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(email),
        signal,
      });
    } catch (error) {
      throw this.classifyNetworkError(error, signal);
    }

    if (response.status === 202) {
      try {
        const body = (await response.json()) as { id?: unknown };
        if (typeof body.id === "string") return { id: body.id };
      } catch {
        // Fall through: accepted, but we lost the answer.
      }
      throw new ProviderError("unknown", "provider accepted but the answer was unreadable");
    }

    const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string; retry_after_ms?: number };
    const detail = body.message ?? body.error ?? "no details";

    if (response.status === 429) {
      const retryAfterMs = body.retry_after_ms ?? Number(response.headers.get("retry-after") ?? 1) * 1000;
      throw new ProviderError("rate_limited", "provider says we are sending too fast", retryAfterMs);
    }
    // 4xx about the message itself. (401/403 are about us, and may be fixed by a deploy: keep trying.)
    if (response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 403 && response.status !== 408) {
      throw new ProviderError("permanent", `provider rejected the message: ${detail}`);
    }
    throw new ProviderError("temporary", `provider answered ${response.status}`);
  }

  async get(id: string, signal?: AbortSignal): Promise<ProviderMessage | null> {
    const response = await this.lookup(`/v1/messages/${encodeURIComponent(id)}`, signal);
    if (response.status === 404) return null;
    if (!response.ok) throw new ProviderError("temporary", `provider answered ${response.status}`);

    return fromWire((await response.json()) as WireMessage);
  }

  async search(reference: string, signal?: AbortSignal): Promise<ProviderMessage[]> {
    const response = await this.lookup(`/v1/messages?reference=${encodeURIComponent(reference)}`, signal);
    if (!response.ok) throw new ProviderError("temporary", `provider answered ${response.status}`);

    return ((await response.json()) as { messages: WireMessage[] }).messages.map(fromWire);
  }

  private async lookup(path: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.lookupTimeoutMs);
    try {
      return await this.request(`${this.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      // A failed read has no side effects, so it is always safe to repeat.
      throw new ProviderError("temporary", `provider lookup failed: ${(error as Error).message}`);
    }
  }

  private classifyNetworkError(error: unknown, signal?: AbortSignal): ProviderError {
    if (signal?.aborted) return new ProviderError("unknown", "provider timeout");

    const code = ((error as { cause?: { code?: string } }).cause?.code ?? "") as string;
    if (NEVER_LEFT.has(code)) return new ProviderError("temporary", `provider unreachable (${code})`);

    // Reset, hang-up, anything else mid-flight: the request may have arrived.
    return new ProviderError("unknown", `connection to provider lost: ${code || (error as Error).message}`);
  }
}
