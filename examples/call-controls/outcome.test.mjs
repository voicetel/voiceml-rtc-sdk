import assert from 'node:assert/strict';
import test from 'node:test';

import { ErrorCode, InvalidStateError, NotSupportedError, voiceMLError } from '@voicetel.com/voiceml-rtc';
import { describeError, describeResult } from './outcome.js';

test('a result is told as done, or as not supported with its reason', () => {
  assert.equal(describeResult('Swap', { status: 'ok' }), 'Swap: done');
  assert.equal(
    describeResult('Three-way call', { status: 'unsupported', reason: 'It needs a platform bridge.' }),
    'Three-way call: not supported. It needs a platform bridge.',
  );
});

test('a blocked microphone is denied', () => {
  assert.match(describeError('Call', voiceMLError(ErrorCode.MicrophonePermissionDenied)), /^Call: denied\. .*31401/);
});

test('a busy or declining far end refused, with the detail the platform gave', () => {
  assert.match(describeError('Call', voiceMLError(ErrorCode.BusyHere, 'SIP 486 Busy Here')), /^Call: refused\. .*SIP 486 Busy Here/);
  assert.match(describeError('Call', voiceMLError(ErrorCode.Decline)), /^Call: refused\. /);
});

test('a request the SDK turned down is refused, and one the browser cannot do is not supported', () => {
  assert.equal(describeError('Hold', new InvalidStateError('The call is over.')), 'Hold: refused. The call is over.');
  assert.equal(describeError('Hold', new NotSupportedError('No audio.')), 'Hold: not supported. No audio.');
});

test('anything else failed, with its reason', () => {
  assert.match(describeError('Hold', voiceMLError(ErrorCode.UnknownError, 'SIP 488')), /^Hold: failed\. .*SIP 488/);
  assert.equal(describeError('Register', new Error('Token server answered 500')), 'Register: failed. Token server answered 500');
  assert.equal(describeError('Register', 'offline'), 'Register: failed. offline');
});
