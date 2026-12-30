import assert from 'node:assert/strict';
import test from 'node:test';

import { InvalidArgumentError, InvalidStateError, NotSupportedError, voiceMLError } from '@voicetel.com/voiceml-rtc';
import { canRetry, inWords, nextStatus, statusOf } from './text-status.js';

const settle = (...statuses) => statuses.reduce(nextStatus);

test('receipts move a text forward', () => {
  assert.equal(settle('sending', 'sent', 'delivered', 'read'), 'read');
  assert.equal(settle('sending', 'sent', 'failed'), 'failed');
});

test('a late receipt never undoes a better one', () => {
  assert.equal(settle('sent', 'read', 'delivered'), 'read');
  assert.equal(settle('sent', 'read', 'failed'), 'read');
  assert.equal(settle('sent', 'delivered', 'failed'), 'delivered');
  assert.equal(settle('sent', 'failed', 'delivered'), 'delivered');
});

test('a receipt that arrives before the answer to send() stays', () => {
  assert.equal(settle('sending', 'delivered', 'sent'), 'delivered');
  assert.equal(settle('sending', 'delivered', 'unanswered'), 'delivered');
});

test('only a text the platform is not known to have can be sent again', () => {
  for (const status of ['refused', 'denied', 'unanswered', 'not registered', 'not sent']) {
    assert.equal(canRetry(status), true, status);
  }
  for (const status of ['sending', 'sent', 'delivered', 'read', 'failed']) {
    assert.equal(canRetry(status), false, status);
  }
});

test('a rejected send() is told apart by its error', () => {
  assert.equal(statusOf(new NotSupportedError('no texts')), 'unsupported');
  assert.equal(statusOf(new InvalidStateError('not registered')), 'not registered');
  assert.equal(statusOf(new InvalidArgumentError('not an address')), 'not sent');
  assert.equal(statusOf(voiceMLError(31201)), 'denied');
  assert.equal(statusOf(voiceMLError(20104)), 'denied');
  assert.equal(statusOf(voiceMLError(53000)), 'unanswered');
  assert.equal(statusOf(voiceMLError(31404)), 'refused');
});

test('sent is not described as delivered', () => {
  assert.match(inWords('sent'), /delivery is not known/);
});
