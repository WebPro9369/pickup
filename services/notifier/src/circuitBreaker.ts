export type BreakerState = "closed" | "open" | "half_open";

/**
 * Stops us hammering a provider that is clearly down.
 *
 *   closed     normal operation; consecutive failures are counted
 *   open       nothing is sent until `cooldownMs` has passed
 *   half_open  exactly one trial send is let through:
 *              success closes the breaker, failure opens it for another cooldown
 *
 * In-process, like the rate limiter.
 */
export class CircuitBreaker {
  private current: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onChange: (state: BreakerState, previous: BreakerState) => void;

  constructor(
    options: { failureThreshold: number; cooldownMs: number },
    now: () => number = () => performance.now(),
    onChange: (state: BreakerState, previous: BreakerState) => void = () => {}
  ) {
    this.failureThreshold = options.failureThreshold;
    this.cooldownMs = options.cooldownMs;
    this.now = now;
    this.onChange = onChange;
  }

  get state(): BreakerState {
    if (this.current === "open" && this.now() - this.openedAt >= this.cooldownMs) this.transition("half_open");
    return this.current;
  }

  /** How many sends may start right now, at most `wanted`. */
  permits(wanted: number): number {
    switch (this.state) {
      case "closed":
        return wanted;
      case "open":
        return 0;
      case "half_open":
        return this.trialInFlight ? 0 : Math.min(wanted, 1);
    }
  }

  /** Call when a send actually starts, after `permits` allowed it. */
  begin(): void {
    if (this.state === "half_open") this.trialInFlight = true;
  }

  success(): void {
    this.failures = 0;
    this.trialInFlight = false;
    if (this.current !== "closed") this.transition("closed");
  }

  failure(): void {
    this.trialInFlight = false;
    this.failures += 1;
    if (this.current === "half_open" || this.failures >= this.failureThreshold) this.open();
  }

  /** Milliseconds until an open breaker will allow a trial; 0 otherwise. */
  retryInMs(): number {
    return this.state === "open" ? Math.max(this.cooldownMs - (this.now() - this.openedAt), 0) : 0;
  }

  private open(): void {
    this.openedAt = this.now();
    if (this.current !== "open") this.transition("open");
  }

  private transition(next: BreakerState): void {
    const previous = this.current;
    this.current = next;
    this.onChange(next, previous);
  }
}
