import assert from 'node:assert/strict';
import test from 'node:test';

import { receivesVideo, resultLine } from './video-status.js';

test('a supported result needs no reason', () => {
  assert.equal(resultLine('Camera', { status: 'supported' }), 'Camera: supported');
});

test('unsupported, denied and failed carry their reason', () => {
  assert.equal(resultLine('Screen sharing', { status: 'unsupported', reason: 'Not in calls.' }), 'Screen sharing: unsupported. Not in calls.');
  assert.equal(
    resultLine('Camera', { status: 'denied', reason: 'Permission was denied.', originalError: new Error('Permission denied') }),
    'Camera: denied. Permission was denied. (Permission denied)',
  );
  assert.equal(resultLine('Camera', { status: 'failed' }), 'Camera: failed. No reason was given.');
});

test('video arrives only on a live track that is not muted', () => {
  const stream = (...tracks) => ({ getVideoTracks: () => tracks });
  assert.equal(receivesVideo(undefined), false);
  assert.equal(receivesVideo(null), false);
  assert.equal(receivesVideo(stream()), false);
  assert.equal(receivesVideo(stream({ readyState: 'live', muted: true })), false);
  assert.equal(receivesVideo(stream({ readyState: 'ended', muted: false })), false);
  assert.equal(receivesVideo(stream({ readyState: 'live', muted: true }, { readyState: 'live', muted: false })), true);
});
