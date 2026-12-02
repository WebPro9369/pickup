/**
 * Exponential backoff with "full jitter": a random delay between 0 and
 * min(cap, base * 2^(attempt - 1)).
 *
 * The jitter matters as much as the growth. Without it, everything that failed
 * together retries together, and a provider that just recovered is knocked over
 * again by a synchronised wave.
 *
 * `attempt` is the number of tries made so far (1 after the first failure).
 */
export function backoffDelay(attempt: number, baseMs: number, capMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(attempt - 1, 0));
  return Math.floor(random() * ceiling);
}
