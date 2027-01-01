// How long a watch that ended is left alone before it is asked for again.

/** The first wait, in milliseconds. */
export const RETRY_MIN_MS = 2_000;
/** The longest the doubling reaches, in milliseconds: five minutes. */
export const RETRY_MAX_MS = 300_000;
/** The longest a `Retry-After` is honored for, in milliseconds: an hour, as a registration's. */
export const RETRY_AFTER_MAX_MS = 3_600_000;
/** The shortest a watch stays active before its backoff starts over, in milliseconds: a minute. */
export const STEADY_MIN_MS = 60_000;

/** The reasons of a terminating NOTIFY after which a client is not to subscribe again (RFC 6665, section 4.1.3). */
const FINAL_REASONS: ReadonlySet<string> = new Set(['rejected', 'noresource', 'invariant']);

/**
 * The wait before the next attempt, in milliseconds. `attempts` is how many
 * attempts in a row ended without the subscription staying active: the
 * wait doubles with each, from two seconds up to five minutes. A
 * `Retry-After` the platform gave, in seconds, is honored when it is longer.
 */
export function retryDelayMs(attempts: number, retryAfterSeconds?: number): number {
  const doublings = Number.isFinite(attempts) ? Math.max(0, Math.floor(attempts) - 1) : 0;
  const backoff = Math.min(RETRY_MIN_MS * 2 ** Math.min(doublings, 20), RETRY_MAX_MS);
  const asked = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? retryAfterSeconds * 1_000
    : 0;
  return Math.min(Math.max(backoff, asked), RETRY_AFTER_MAX_MS);
}

/** The codes after which a subscription is not asked for again. */
export function isFinalRefusal(status: number | undefined): boolean {
  return status === 403 || status === 404;
}

/**
 * The reasons after which a subscription is not asked for again. They are tokens, whose case does not count. The
 * reason comes from outside, through any transport, so one that is no text is no reason.
 */
export function isFinalReason(reason: unknown): boolean {
  return typeof reason === 'string' && FINAL_REASONS.has(reason.toLowerCase());
}

/**
 * Whether a watch was active for long enough to start its backoff over: a
 * minute, or as long as the wait it had reached. One that the platform takes
 * and ends at once would otherwise be asked for every two seconds.
 */
export function wasSteady(activeMs: number, attempts: number): boolean {
  return activeMs >= Math.max(STEADY_MIN_MS, retryDelayMs(attempts));
}
