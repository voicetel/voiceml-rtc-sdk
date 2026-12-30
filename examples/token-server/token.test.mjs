// Checks the minted token against the documented shape, and that the SDK
// itself reads it. Run with `npm test`. Uses made-up credentials only.

import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeToken } from '@voicetel.com/voiceml-rtc';
import { createAccessToken, MAX_TTL_SECONDS } from './token.mjs';

const credentials = {
  accountSid: `AC${'0'.repeat(32)}`,
  apiKeySid: `SK${'1'.repeat(32)}`,
  apiKeySecret: 'not-a-real-secret',
};
const app = `AP${'2'.repeat(32)}`;
const part = (token, index) => JSON.parse(Buffer.from(token.split('.')[index], 'base64url').toString());

test('the header and claims are the platform format', () => {
  const token = createAccessToken({ ...credentials, identity: 'alice', outgoingApplicationSid: app, now: 1_000 });

  assert.deepEqual(part(token, 0), { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  const payload = part(token, 1);
  assert.equal(payload.iss, credentials.apiKeySid);
  assert.equal(payload.sub, credentials.accountSid);
  assert.equal(payload.iat, 1_000);
  assert.equal(payload.exp, 1_000 + 3600);
  assert.match(payload.jti, new RegExp(`^${credentials.apiKeySid}-[0-9a-f]{32}$`));
  assert.deepEqual(payload.grants, {
    identity: 'alice',
    voice: { incoming: { allow: true }, outgoing: { application_sid: app } },
  });
});

test('the signature is HMAC-SHA256 with the key secret', () => {
  const token = createAccessToken({ ...credentials, identity: 'alice' });
  const [header, payload, signature] = token.split('.');
  // HS256 signature keyed by the API key secret, not a stored password.
  const expected = createHmac('sha256', credentials.apiKeySecret).update(`${header}.${payload}`).digest('base64url');
  assert.equal(signature, expected);
});

test('without an application there is no outgoing grant', () => {
  const token = createAccessToken({ ...credentials, identity: 'bob' });
  assert.deepEqual(part(token, 1).grants.voice, { incoming: { allow: true } });
});

test('direct calls are granted only when asked for', () => {
  const outgoing = (options) => part(createAccessToken({ ...credentials, identity: 'bob', outgoingApplicationSid: app, ...options }), 1).grants.voice.outgoing;
  assert.deepEqual(outgoing({ allowDirectCalls: true }), { application_sid: app, direct: true });
  assert.deepEqual(outgoing({ allowDirectCalls: false }), { application_sid: app });
  assert.throws(() => outgoing({ allowDirectCalls: true, outgoingApplicationSid: undefined }), /outgoingApplicationSid/);
});

test('the SDK reads the identity and expiry', () => {
  const now = Math.floor(Date.now() / 1000);
  const claims = decodeToken(createAccessToken({ ...credentials, identity: 'carol', now }));
  assert.equal(claims?.grants?.identity, 'carol');
  assert.equal(claims?.exp, now + 3600);
});

test('bad input is refused', () => {
  assert.throws(() => createAccessToken({ ...credentials, identity: 'no spaces' }), /identity/);
  assert.throws(() => createAccessToken({ ...credentials, identity: 'a', ttlSeconds: MAX_TTL_SECONDS + 1 }), /ttlSeconds/);
  assert.throws(() => createAccessToken({ ...credentials, apiKeySid: 'AC123', identity: 'a' }), /apiKeySid/);
  assert.throws(() => createAccessToken({ ...credentials, identity: 'a', outgoingApplicationSid: 'nope' }), /outgoingApplicationSid/);
});
