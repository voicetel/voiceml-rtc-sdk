// The subscription manager and what the surfaces read of it.

export {
  DEFAULT_MAX_SUBSCRIPTIONS,
  MAX_NOTIFICATION_BODY,
  SubscriptionManager,
} from './manager.js';
export type {
  SubscriptionDetail,
  SubscriptionManagerOptions,
  SubscriptionNotDone,
  SubscriptionNotification,
  SubscriptionOk,
  Watch,
  WatchOptions,
} from './manager.js';
export type { SubscriptionResult, SubscriptionState } from '../types.js';
export { RETRY_AFTER_MAX_MS, RETRY_MAX_MS, RETRY_MIN_MS, isFinalRefusal, retryDelayMs } from './backoff.js';
export { isEventPackage, normalizeTarget, resolveTarget, splitAddress } from './target.js';
export type { TargetAddress } from './target.js';
