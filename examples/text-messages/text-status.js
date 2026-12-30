// What became of a text this page sent, and what to call a failure.
import { ErrorCode, InvalidStateError, isVoiceMLError, NotSupportedError } from '@voicetel.com/voiceml-rtc';

// Receipts arrive in any order, and one can arrive before send() resolves. A
// status gives way only to one of the same rank or higher, so `read` never goes
// back to `delivered`, and neither goes back to `failed`.
const RANK = { failed: 2, sent: 1, delivered: 3, read: 4 };
const rank = (status) => RANK[status] ?? 0;

/** The status to show, given the one shown now and the one that arrived. */
export function nextStatus(current, arrived) {
  return rank(arrived) >= rank(current) ? arrived : current;
}

/** Whether it makes sense to send the text again: the platform is not known to have it. */
export function canRetry(status) {
  return rank(status) === 0 && status !== 'sending';
}

const DENIED = new Set([
  ErrorCode.Authorization,
  ErrorCode.AuthenticationFailed,
  ErrorCode.AccessTokenInvalidVoice,
  ErrorCode.AccessTokenExpiredVoice,
]);

// No answer, or one that does not say whether the text went on.
const UNCLEAR = new Set([
  ErrorCode.SignalingConnectionError,
  ErrorCode.ConnectionTimeout,
  ErrorCode.TemporarilyUnavailable,
]);

/** The status of a text whose send() rejected with this error. */
export function statusOf(error) {
  if (error instanceof NotSupportedError) return 'unsupported';
  if (error instanceof InvalidStateError) return 'not registered';
  // Such as an address no text can go to: nothing was sent.
  if (!isVoiceMLError(error)) return 'not sent';
  if (DENIED.has(error.code)) return 'denied';
  return UNCLEAR.has(error.code) ? 'unanswered' : 'refused';
}

const WORDS = {
  sending: 'sending…',
  sent: 'sent: the platform took it, delivery is not known',
  delivered: 'delivered to the recipient’s application',
  read: 'read',
  failed: 'failed: the recipient’s side could not deliver it',
  unsupported: 'unsupported: this device carries no texts',
  'not registered': 'not sent: the device is not registered',
  'not sent': 'not sent',
  denied: 'denied: the platform did not accept this device’s token or address',
  refused: 'refused by the platform',
  unanswered: 'no clear answer: it may or may not have gone out',
};

/** A status in words. */
export function inWords(status) {
  return WORDS[status] ?? status;
}
