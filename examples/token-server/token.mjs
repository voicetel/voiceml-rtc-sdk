// Mints a VoiceML access token.
//
// A VoiceML access token is a JWT in the platform's access-token shape, so
// anything that already mints tokens of this shape only has
// to swap the credentials it signs with:
//
//   header  { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' }
//   payload {
//     iss: 'SK…',             // the SID of the API key that signs the token
//     sub: 'AC…',             // the account the device belongs to
//     iat, exp,               // seconds since the epoch; at most 24 hours apart
//     jti: 'SK…-<random>',    // a unique ID for this token
//     grants: {
//       identity: 'alice',    // who the device registers as (client:alice)
//       voice: {
//         incoming: { allow: true },                   // may receive calls
//         outgoing: {                                  // may place calls (optional)
//           application_sid: 'AP…',
//           direct: true,                              // also straight to a client (optional)
//         },
//       },
//     },
//   }
//
// signed with HMAC-SHA256 using the API key's secret. The platform refuses a
// token with no voice grant or a bad signature, an expired one, and one that
// lives longer than 24 hours; the device reports each as a VoiceMLError
// (see "Error Handling" in the SDK's README).
//
// This module has no dependencies: it uses node:crypto only.

import { createHmac, randomBytes } from 'node:crypto';

/** The longest lifetime the platform accepts, in seconds. */
export const MAX_TTL_SECONDS = 24 * 60 * 60;

/** What the SDK accepts as an identity: 1 to 121 ASCII letters, digits or underscores. */
export const IDENTITY_PATTERN = /^[A-Za-z0-9_]{1,121}$/;

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Creates a signed access token.
 *
 * @param {object} options
 * @param {string} options.accountSid   The account SID (AC…).
 * @param {string} options.apiKeySid    The API key SID (SK…).
 * @param {string} options.apiKeySecret The API key secret, shown once when the key was created.
 * @param {string} options.identity     The identity the device registers as.
 * @param {string} [options.outgoingApplicationSid] The TwiML application (AP…) that answers
 *   the device's outgoing calls. Leave it out for a device that only receives calls.
 * @param {boolean} [options.allowDirectCalls=false] Whether the device may also call a client
 *   of the account directly, without the application (`connect({ direct: true })`).
 * @param {number} [options.ttlSeconds=3600] How long the token is valid, at most 24 hours.
 * @param {number} [options.now] The current time in seconds, for tests.
 * @returns {string} The JWT, ready for `new Device(token)`.
 */
export function createAccessToken({
  accountSid,
  apiKeySid,
  apiKeySecret,
  identity,
  outgoingApplicationSid,
  allowDirectCalls = false,
  ttlSeconds = 3600,
  now = Math.floor(Date.now() / 1000),
}) {
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid ?? '')) throw new Error('accountSid must be an account SID (AC…)');
  if (!/^SK[0-9a-f]{32}$/i.test(apiKeySid ?? '')) throw new Error('apiKeySid must be an API key SID (SK…)');
  if (!apiKeySecret) throw new Error('apiKeySecret is required');
  if (!IDENTITY_PATTERN.test(identity ?? '')) {
    throw new Error('identity must be 1 to 121 ASCII letters, digits or underscores');
  }
  if (outgoingApplicationSid && !/^AP[0-9a-f]{32}$/i.test(outgoingApplicationSid)) {
    throw new Error('outgoingApplicationSid must be an application SID (AP…)');
  }
  if (allowDirectCalls && !outgoingApplicationSid) {
    throw new Error('allowDirectCalls needs outgoingApplicationSid');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be a whole number from 1 to ${MAX_TTL_SECONDS}`);
  }

  const voice = { incoming: { allow: true } };
  if (outgoingApplicationSid) {
    voice.outgoing = { application_sid: outgoingApplicationSid, ...(allowDirectCalls ? { direct: true } : {}) };
  }

  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    iss: apiKeySid,
    sub: accountSid,
    iat: now,
    exp: now + ttlSeconds,
    jti: `${apiKeySid}-${randomBytes(16).toString('hex')}`,
    grants: { identity, voice },
  };

  const unsigned = `${base64url(header)}.${base64url(payload)}`;
  // HS256 signature of a short-lived access token, keyed by the API key secret, not a stored password.
  const signature = createHmac('sha256', apiKeySecret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}
