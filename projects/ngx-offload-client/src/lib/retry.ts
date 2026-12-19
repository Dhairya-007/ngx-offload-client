import { DEFAULT_RETRY_STATUSES, RetryPolicy } from './core/protocol';

/**
 * How often, and how patiently, a failed request is tried again.
 *
 * A plain number is shorthand for that many extra attempts with the default backoff. Network
 * failures and timeouts are always retried; HTTP responses only when their status is in
 * `statuses`.
 */
export type OffloadRetry =
  | number
  | {
      /** Extra attempts after the first. */
      attempts: number;
      /** Delay before the first retry in ms, doubling with each further attempt. Default `300`. */
      delay?: number;
      /** Upper bound for the backoff, and for a `Retry-After` header, in ms. Default `10000`. */
      maxDelay?: number;
      /** Retried HTTP statuses. Default `[408, 425, 429, 500, 502, 503, 504]`. */
      statuses?: readonly number[];
    };

const DEFAULTS = { delay: 300, maxDelay: 10_000, statuses: DEFAULT_RETRY_STATUSES };

/** Expands the shorthand into the fully specified policy the worker runs on. */
export function resolveRetry(retry: OffloadRetry | undefined): RetryPolicy | null {
  const options = typeof retry === 'number' ? { attempts: retry } : retry;
  if (!options || options.attempts <= 0) return null;
  return { ...DEFAULTS, ...options };
}
