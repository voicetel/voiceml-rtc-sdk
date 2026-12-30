import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeError,
  describeMicrophoneTest,
  describeOutputTest,
  describePermission,
  describePermissionRequest,
  describePreflightFailure,
  describePreflightReport,
  describeSample,
  describeWarning,
} from './describe.js';

const denied = Object.assign(new Error('PermissionDeniedError (31401): The microphone was refused.'), { code: 31401 });
const blocked = { message: 'Microphone access is blocked for this page.', steps: [] };

test('an error shows its message, and anything else itself', () => {
  assert.equal(describeError(denied), 'PermissionDeniedError (31401): The microphone was refused.');
  assert.equal(describeError(new Error('Token server answered 503')), 'Token server answered 503');
  assert.equal(describeError('plain'), 'plain');
});

test('a permission state the browser does not report is called unsupported', () => {
  assert.match(describePermission({ status: 'supported', state: 'prompt', recovery: { message: 'The browser will ask.' } }), /^Permission: prompt\. The browser will ask\.$/);
  assert.match(describePermission({ status: 'unsupported', state: 'unknown', recovery: { message: 'Ask instead.' } }), /unsupported.*Ask instead\./);
});

test('a refused request gives its status and its reason', () => {
  assert.equal(
    describePermissionRequest({ status: 'denied', recovery: blocked, error: denied }),
    'Request denied: Microphone access is blocked for this page. (PermissionDeniedError (31401): The microphone was refused.)',
  );
});

test('a silent microphone completes the test and is not called working', () => {
  const levels = { average: 0.1, peak: 0.456, samples: 20 };
  const recovery = { message: 'Microphone access is granted.' };
  assert.match(describeMicrophoneTest({ status: 'completed', detected: true, levels, recovery }), /completed: sound was detected \(average 0\.10, peak 0\.46\)/);
  assert.match(describeMicrophoneTest({ status: 'completed', detected: false, levels, recovery }), /no sound was detected/);
  assert.match(describeMicrophoneTest({ status: 'failed', levels, recovery: blocked, error: denied }), /failed: .*31401/);
  assert.match(describeMicrophoneTest({ status: 'unsupported', levels, recovery: { message: 'No meter.' } }), /unsupported: No meter\.$/);
});

test('each outcome of the output test names the output or the reason', () => {
  assert.match(describeOutputTest({ status: 'completed', device: 'selected', outputSelection: 'supported' }), /selected speaker/);
  assert.match(describeOutputTest({ status: 'completed', device: 'default', outputSelection: 'unsupported' }), /default output/);
  assert.match(describeOutputTest({ status: 'failed', device: 'default', outputSelection: 'supported', error: denied }), /failed on the default output \(PermissionDeniedError \(31401\)/);
  assert.match(describeOutputTest({ status: 'unsupported', device: 'selected', outputSelection: 'unsupported' }), /chosen speaker/);
  assert.match(describeOutputTest({ status: 'unsupported', device: 'default', outputSelection: 'unsupported' }), /cannot play it/);
});

test('a stopped preflight test is not shown as a fault', () => {
  assert.match(describePreflightFailure({ code: 31008 }), /^Test stopped/);
  assert.match(describePreflightFailure(denied), /^Test failed: .*31401/);
});

test('a completed preflight test says when nothing was measured', () => {
  assert.match(describePreflightReport({ callSid: undefined }), /not answered/);
  assert.match(describePreflightReport({ callSid: 'CA1' }), /before its quality/);
  assert.match(describePreflightReport({ callSid: 'CA1', callQuality: 'great' }), /quality is great/);
});

test('a sample without a score or a round trip says so', () => {
  assert.equal(
    describeSample(1, { mos: null, jitter: 2, rtt: undefined, totals: { packetsLost: 0 } }),
    'Sample 1: score not measured, jitter 2.0 ms, round trip not measured, packets lost 0',
  );
});

test('a warning shows its limit, when it has one', () => {
  assert.equal(describeWarning({ name: 'high-rtt', rtcWarning: { threshold: { name: 'max', value: 400 } } }), 'high-rtt (max 400)');
  assert.equal(describeWarning({ name: 'ice-connectivity-lost' }), 'ice-connectivity-lost');
});
