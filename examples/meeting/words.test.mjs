import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeError,
  describeMissing,
  describeParticipant,
  describeResult,
  describeRoom,
  describeState,
  describeTile,
  nameOf,
} from './words.js';

const meetingError = (code, message = 'service text') =>
  Object.assign(new Error(message), { name: 'MeetingError', code });

test('every session state has its own words', () => {
  const words = ['idle', 'connecting', 'connected', 'reconnecting', 'closed'].map(describeState);
  assert.equal(new Set(words).size, 5);
  assert.ok(words.every((text) => !text.startsWith('Unknown')));
  assert.equal(describeState('other'), 'Unknown state: other');
});

test('every error code of the contract has words, and keeps the code and the message', () => {
  const codes = [
    'unauthorized', 'removed', 'ended', 'room_full', 'locked', 'budget_audio_only',
    'budget_blocked', 'not_allowed', 'not_configured', 'conflict', 'rate_limited', 'unavailable',
  ];
  for (const code of codes) {
    const text = describeError(meetingError(code));
    assert.ok(text.endsWith(` (${code}: service text)`), text);
    assert.ok(text.length > ` (${code}: service text)`.length, text);
  }
  assert.match(describeError(meetingError('not_configured')), /not set up for this account/);
});

test('an error that is not a MeetingError is shown by its message', () => {
  assert.equal(describeError(new TypeError('bad url')), 'bad url');
  assert.equal(describeError('plain'), 'plain');
  assert.equal(describeError(meetingError('new_code', 'later')), 'later');
});

test('a result says what happened and why', () => {
  assert.equal(describeResult('Camera', { status: 'ok' }, 'on'), 'Camera: on');
  assert.equal(describeResult('Camera', { status: 'denied', reason: 'Refused.' }, 'on'), 'Camera: permission denied. Refused.');
  assert.equal(describeResult('Camera', { status: 'unsupported', reason: 'No API.' }, 'on'), 'Camera: not supported here. No API.');
  assert.equal(describeResult('Camera', { status: 'failed' }, 'on'), 'Camera: failed');
});

test('a participant is described by name, role and state', () => {
  const bob = { id: 'p2', displayName: 'Bob', role: 'host', state: { micMuted: true, cameraOff: false, hand: true } };
  assert.equal(describeParticipant(bob, { localId: 'p1', activeSpeakerId: 'p2' }), 'Bob, host, muted, hand raised, speaking');
  assert.equal(describeParticipant(bob, { localId: 'p2', activeSpeakerId: null }), 'Bob (you), host, muted, hand raised');
  assert.equal(nameOf(undefined), 'Unnamed participant');
  assert.equal(nameOf({ displayName: ' ' }), 'Unnamed participant');
});

test('a tile says whose video it is and where it comes from', () => {
  assert.equal(describeTile({ source: 'camera' }, { displayName: 'Bob' }), 'Bob: camera');
  assert.equal(describeTile({ source: 'screen' }, undefined), 'Unnamed participant: shared screen');
});

test('the room line is empty unless something is unusual', () => {
  const view = { recording: false, locked: false, chatDisabled: false, budgetMode: 'normal' };
  assert.equal(describeRoom(view), '');
  assert.equal(describeRoom({ ...view, recording: true, chatDisabled: true }), 'The host is recording this meeting. Chat is turned off.');
  assert.match(describeRoom({ ...view, budgetMode: 'audio_only' }), /limited to audio/);
});

test('only missing browser features are listed, with their reason', () => {
  const yes = { supported: true };
  assert.deepEqual(describeMissing({ audio: yes, video: yes, screenShare: yes, recorder: yes }), []);
  assert.deepEqual(
    describeMissing({ audio: yes, video: yes, screenShare: { supported: false, reason: 'No getDisplayMedia.' }, recorder: yes }),
    ['Screen sharing: not supported here. No getDisplayMedia.'],
  );
});
