// What the page says about lamps, the mailbox, presence and results.
// Plain functions from the SDK's values to text, so they can be tested
// without a browser. The page writes the text with textContent.

/** Splits "1001, 1002" into targets: on commas and spaces, each one once. */
export function parseTargets(text) {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

const SUBSCRIPTIONS = {
  pending: 'asked for, no answer yet',
  active: 'active',
  terminated: 'ended, will be asked for again by itself',
  refused: 'refused by the platform, not asked for again',
};

/** The state of one subscription in words. */
export function subscriptionText(subscription) {
  return SUBSCRIPTIONS[subscription] ?? subscription;
}

/** A lamp in words. `unknown` is never shown as idle. */
export function lampText({ state, direction }) {
  return direction ? `${state} (${direction})` : state;
}

const STATUSES = {
  available: 'available',
  away: 'away',
  busy: 'busy',
  dnd: 'do not disturb',
  offline: 'offline',
  unknown: 'unknown',
};

/** A presence status in words. */
export function statusText(status) {
  return STATUSES[status] ?? status;
}

/** The user's own status, from `device.presence.published`. */
export function publishedText(published) {
  if (!published) return 'nothing published';
  const status = statusText(published.status);
  return published.note ? `${status}: ${published.note}` : status;
}

function countText(count, urgent, name) {
  return urgent ? `${count} ${name} (${urgent} urgent)` : `${count} ${name}`;
}

/**
 * The mailbox in words, from `device.voicemail.state` and whether the page
 * asked to watch it. The state is null until the platform has said something.
 */
export function mailboxText(state, watching) {
  if (!watching) return 'Not watched.';
  if (!state) {
    return 'Nothing heard from the platform yet. If this stays, the subscription may have been refused: click Watch to ask again.';
  }
  const lamp = state.waiting ? 'Messages are waiting' : 'No messages are waiting';
  // Counts are optional: the platform may only say that something waits.
  const counts = state.newMessages === undefined
    ? 'no counts given'
    : `${countText(state.newMessages, state.newUrgent, 'new')}, ${countText(state.oldMessages, state.oldUrgent, 'old')}`;
  return `${lamp}: ${counts}. Subscription ${subscriptionText(state.subscription)}.`;
}

const NOT_DONE = {
  unsupported: 'not supported',
  refused: 'refused',
  denied: 'denied',
  failed: 'failed',
};

/** The result of a control in words, with its reason when it was not done. */
export function resultText(action, result) {
  if (result.status === 'ok') return `${action}: ok`;
  return `${action}: ${NOT_DONE[result.status] ?? result.status}. ${result.reason ?? 'No reason given.'}`;
}
