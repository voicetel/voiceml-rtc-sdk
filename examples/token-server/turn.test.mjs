// Checks the Cloudflare TURN request against a fake fetch. No network, no real keys.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchTurnIceServers } from './turn.mjs';

const iceServers = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'opaque', credential: 'opaque' },
];

function fakeFetch(status, body) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { fetch, calls };
}

test('calls generate-ice-servers with the key and the ttl', async () => {
  const { fetch, calls } = fakeFetch(201, { iceServers });
  const result = await fetchTurnIceServers({ keyId: 'test-key-id', apiToken: 'k1-not-real', ttlSeconds: 3600, fetch });

  assert.deepEqual(result, iceServers);
  assert.equal(calls[0].url, 'https://rtc.live.cloudflare.com/v1/turn/keys/test-key-id/credentials/generate-ice-servers');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k1-not-real');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 3600 });
});

test('the ttl defaults to 86400', async () => {
  const { fetch, calls } = fakeFetch(201, { iceServers });
  await fetchTurnIceServers({ keyId: 'k', apiToken: 't', fetch });
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 86400 });
});

test('anything but 201 with an iceServers array is an error', async () => {
  await assert.rejects(fetchTurnIceServers({ keyId: 'k', apiToken: 't', fetch: fakeFetch(401, {}).fetch }), /401/);
  // The older endpoint's single-object shape is not accepted.
  const single = { iceServers: { urls: ['turn:x'], username: 'u', credential: 'c' } };
  await assert.rejects(fetchTurnIceServers({ keyId: 'k', apiToken: 't', fetch: fakeFetch(201, single).fetch }), /no iceServers/);
});

test('a ttl outside 60 to 172800 is refused', async () => {
  const { fetch } = fakeFetch(201, { iceServers });
  await assert.rejects(fetchTurnIceServers({ keyId: 'k', apiToken: 't', ttlSeconds: 59, fetch }), /ttlSeconds/);
  await assert.rejects(fetchTurnIceServers({ keyId: 'k', apiToken: 't', ttlSeconds: 172801, fetch }), /ttlSeconds/);
});
