import assert from 'node:assert/strict';
import test from 'node:test';

import { bySender, openTextStore } from './text-store.js';

function fakeStorage() {
  const items = new Map();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: (key) => items.delete(key),
  };
}

const text = (id, from = 'sip:1001@example.invalid') => ({ id, from, sender: '1001', text: `text ${id}`, media: [], wantsReadReceipt: true });

test('a repeated delivery is recognised after a reload', () => {
  const storage = fakeStorage();
  assert.equal(openTextStore(storage, 'alice').addReceived(text('m1')), true);

  const reloaded = openTextStore(storage, 'alice');
  assert.equal(reloaded.addReceived(text('m1')), false);
  assert.equal(reloaded.read().received.length, 1);
});

test('the same id from another sender is another text', () => {
  const store = openTextStore(fakeStorage(), 'alice');
  store.addReceived(text('m1'));
  assert.equal(store.addReceived(text('m1', 'sip:1002@example.invalid')), true);
  assert.deepEqual([...bySender(store.read().received).keys()], ['sip:1001@example.invalid', 'sip:1002@example.invalid']);
});

test('a text that cannot be written throws and is not kept', () => {
  const storage = fakeStorage();
  const store = openTextStore({ ...storage, setItem: () => { throw new Error('quota exceeded'); } }, 'alice');
  assert.throws(() => store.addReceived(text('m1')), /quota exceeded/);
  assert.deepEqual(store.read().received, []);
});

test('each identity has its own texts', () => {
  const storage = fakeStorage();
  const alice = openTextStore(storage, 'alice');
  const bob = openTextStore(storage, 'bob');
  alice.addReceived(text('m1'));
  assert.deepEqual(bob.read().received, []);
  bob.clear();
  assert.equal(alice.read().received.length, 1);
  alice.clear();
  assert.deepEqual(alice.read(), { received: [], sent: [] });
});

test('marking a text read keeps the rest', () => {
  const store = openTextStore(fakeStorage(), 'alice');
  store.addReceived(text('m1'));
  store.addReceived(text('m2'));
  store.markRead(text('m1'));
  assert.deepEqual(store.read().received.map(({ id, isRead }) => [id, isRead]), [['m1', true], ['m2', false]]);
});

test('a sent text is changed by its id, and an unknown one is reported', () => {
  const store = openTextStore(fakeStorage(), 'alice');
  store.addSent({ id: 's1', to: '1002', text: 'hello', status: 'sending' });
  assert.equal(store.updateSent('s1', () => ({ status: 'sent' })), true);
  assert.equal(store.read().sent[0].status, 'sent');
  assert.equal(store.updateSent('other', () => ({ status: 'read' })), false);
});
