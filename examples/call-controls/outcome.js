// Says in words what became of a control: done, not supported, denied,
// refused or failed, always with the reason.

import { ErrorCode, isVoiceMLError } from '@voicetel.com/voiceml-rtc';

// The browser or the platform did not allow it.
const DENIED = new Set([
  ErrorCode.MicrophonePermissionDenied,
  ErrorCode.Authorization,
  ErrorCode.AccessTokenInvalidVoice,
  ErrorCode.AccessTokenExpiredVoice,
]);

// The far end, or the platform for it, said no.
const REFUSED = new Set([
  ErrorCode.ConnectionDeclined,
  ErrorCode.NotFound,
  ErrorCode.TemporarilyUnavailable,
  ErrorCode.BusyHere,
  ErrorCode.Decline,
]);

/**
 * A control resolves with `ok`, or with `unsupported` and a reason.
 *
 * @param {string} action
 * @param {import('@voicetel.com/voiceml-rtc').CallControlResult<unknown>} result
 */
export function describeResult(action, result) {
  return result.status === 'ok' ? `${action}: done` : `${action}: not supported. ${result.reason}`;
}

/**
 * Everything else is an error: one with a code from the platform or the
 * browser, or a plain one when the SDK turned the request down itself.
 *
 * @param {string} action
 * @param {unknown} error
 */
export function describeError(action, error) {
  if (isVoiceMLError(error)) {
    const word = DENIED.has(error.code) ? 'denied' : REFUSED.has(error.code) ? 'refused' : 'failed';
    return `${action}: ${word}. ${error.message}`;
  }
  const name = error instanceof Error ? error.name : '';
  const reason = error instanceof Error ? error.message : String(error);
  if (name === 'NotSupportedError') return `${action}: not supported. ${reason}`;
  if (name === 'InvalidStateError' || name === 'InvalidArgumentError') return `${action}: refused. ${reason}`;
  return `${action}: failed. ${reason}`;
}
