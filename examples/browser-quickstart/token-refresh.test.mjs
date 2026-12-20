import assert from 'node:assert/strict';
import test from 'node:test';

import { createTokenRefresher } from './token-refresh.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(fetchToken) {
  const listeners = new Map();
  const updates = [];
  const errors = [];
  const logs = [];
  const device = {
    state: 'registered',
    on: (name, listener) => listeners.set(name, listener),
    updateToken: (token) => updates.push(token),
  };
  const renew = createTokenRefresher(
    device,
    fetchToken,
    (error) => errors.push(error),
    (message) => logs.push(message),
  );
  return { device, listeners, updates, errors, logs, renew };
}

test('a missing token endpoint is a configuration error', () => {
  assert.throws(
    () => createTokenRefresher({}, undefined, () => undefined),
    /fetchToken must be a function/,
  );
});

test('overlapping expiry notices share one fetch and one update', async () => {
  const pending = deferred();
  let fetches = 0;
  const h = harness(() => {
    fetches += 1;
    return pending.promise;
  });

  const first = h.renew();
  await h.renew();
  assert.equal(fetches, 1);

  pending.resolve('fresh-token');
  await first;

  assert.equal(fetches, 1);
  assert.deepEqual(h.updates, ['fresh-token']);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.logs, ['Token renewed']);
});

test('a transient failure is reported and a later notice can retry', async () => {
  let attempts = 0;
  const h = harness(() => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error('endpoint offline')) : Promise.resolve('fresh-token');
  });

  await h.renew();
  assert.equal(h.updates.length, 0);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0].message, /endpoint offline/);

  await h.renew();
  assert.deepEqual(h.updates, ['fresh-token']);
  assert.equal(h.errors.length, 1);
});

test('a result that arrives after destroy is ignored', async () => {
  const pending = deferred();
  const h = harness(() => pending.promise);
  const renewing = h.renew();

  h.device.state = 'destroyed';
  h.listeners.get('destroyed')();
  pending.resolve('late-token');
  await renewing;

  assert.deepEqual(h.updates, []);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.logs, []);
});
