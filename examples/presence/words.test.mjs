import assert from 'node:assert/strict';
import test from 'node:test';

import { lampText, mailboxText, parseTargets, publishedText, resultText, statusText, subscriptionText } from './words.js';

test('targets are split on commas and spaces, each one once', () => {
  assert.deepEqual(parseTargets(' 1001, 1002  1001,,'), ['1001', '1002']);
  assert.deepEqual(parseTargets('  '), []);
});

test('a lamp shows its state, and the direction when the platform gave one', () => {
  assert.equal(lampText({ state: 'ringing', direction: 'inbound' }), 'ringing (inbound)');
  assert.equal(lampText({ state: 'idle' }), 'idle');
  assert.equal(lampText({ state: 'unknown' }), 'unknown');
});

test('every subscription state has words of its own', () => {
  const words = ['pending', 'active', 'terminated', 'refused'].map(subscriptionText);
  assert.equal(new Set(words).size, 4);
  assert.match(subscriptionText('refused'), /refused by the platform/);
  assert.match(subscriptionText('terminated'), /again by itself/);
});

test('the mailbox tells not watched, not heard from and no messages apart', () => {
  assert.equal(mailboxText(null, false), 'Not watched.');
  assert.match(mailboxText(null, true), /Nothing heard from the platform yet/);
  assert.match(mailboxText({ waiting: false, subscription: 'active' }, true), /^No messages are waiting/);
});

test('the mailbox shows counts only when the platform gave them', () => {
  const state = { waiting: true, subscription: 'active' };
  assert.equal(mailboxText(state, true), 'Messages are waiting: no counts given. Subscription active.');
  assert.equal(
    mailboxText({ ...state, newMessages: 2, oldMessages: 0 }, true),
    'Messages are waiting: 2 new, 0 old. Subscription active.',
  );
  assert.equal(
    mailboxText({ ...state, newMessages: 2, oldMessages: 5, newUrgent: 1, oldUrgent: 0 }, true),
    'Messages are waiting: 2 new (1 urgent), 5 old. Subscription active.',
  );
});

test('the own status shows its note, and nothing published as such', () => {
  assert.equal(publishedText(null), 'nothing published');
  assert.equal(publishedText({ status: 'away' }), 'away');
  assert.equal(publishedText({ status: 'dnd', note: 'In a workshop' }), 'do not disturb: In a workshop');
  assert.equal(statusText('unknown'), 'unknown');
});

test('a result that was not done is shown with its reason', () => {
  assert.equal(resultText('Watch 1001', { status: 'ok' }), 'Watch 1001: ok');
  for (const [status, words] of [['unsupported', 'not supported'], ['refused', 'refused'], ['denied', 'denied'], ['failed', 'failed']]) {
    assert.equal(resultText('Watch 1001', { status, reason: 'Because.' }), `Watch 1001: ${words}. Because.`);
  }
});
