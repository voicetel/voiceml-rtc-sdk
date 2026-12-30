// A minimal token server for the VoiceML RTC SDK examples.
//
//   GET /api/token?identity=alice
//   GET /api/voiceml/token?identity=alice (backward-compatible alias)
//   → 200 { "identity": "alice", "token": "<JWT>", "expiresAt": "2026-…Z" }
//
// With TURN_KEY_ID and TURN_KEY_API_TOKEN set, the answer also carries
// "iceServers": Cloudflare Realtime TURN credentials for this user, for
// networks that block UDP (see turn.mjs and ../cloudflare-turn).
//
// Run it with `npm start` after copying .env.example to .env and filling it in.
//
// IMPORTANT: this server hands a token to anyone who asks, for any identity.
// That is fine on your own machine. In a real application, authenticate the
// user first (your session cookie, your login) and derive the identity from
// who they are, never from the request.

import { createServer } from 'node:http';
import { createAccessToken, IDENTITY_PATTERN } from './token.mjs';
import { fetchTurnIceServers, TURN_TTL } from './turn.mjs';

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} (see .env.example).`);
    process.exit(1);
  }
  return value;
}

// A setting that widens what a token may do is on only when it says so exactly.
function enabled(name) {
  const value = process.env[name] || 'false';
  if (value !== 'true' && value !== 'false') {
    console.error(`${name} must be true or false.`);
    process.exit(1);
  }
  return value === 'true';
}

const config = {
  accountSid: required('VOICEML_ACCOUNT_SID'),
  apiKeySid: required('VOICEML_SIGNING_KEY_SID'),
  apiKeySecret: required('VOICEML_SIGNING_KEY_SECRET'),
  // Optional: without it, devices can receive calls but not place them.
  outgoingApplicationSid: process.env.VOICEML_TWIML_APP_SID || undefined,
  // Optional: also lets devices call a client directly, without the application.
  allowDirectCalls: enabled('VOICEML_ALLOW_DIRECT_CALLS'),
  ttlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 3600),
};
// Optional: Cloudflare Realtime TURN. Both stay on this server.
const turn = process.env.TURN_KEY_ID && process.env.TURN_KEY_API_TOKEN
  ? {
      keyId: process.env.TURN_KEY_ID,
      apiToken: process.env.TURN_KEY_API_TOKEN,
      ttlSeconds: Number(process.env.TURN_TTL_SECONDS || TURN_TTL.default),
    }
  : undefined;
const port = Number(process.env.PORT || 3000);
// Loopback by default: without authentication, exposing this server to the
// network would let anyone mint a token for any identity. Set HOST explicitly
// only behind your own authentication.
const host = process.env.HOST || '127.0.0.1';
// Optional: an origin allowed to call this server from a browser, such as
// http://localhost:8080 for the cdn-script-tag example. The Vite examples
// proxy /api to this server, so they need no CORS.
const allowedOrigin = process.env.ALLOWED_ORIGIN || '';

// Fail at startup, not on the first request, if the settings are wrong.
try {
  createAccessToken({ ...config, identity: 'startup_check' });
  if (turn && (!Number.isInteger(turn.ttlSeconds) || turn.ttlSeconds < TURN_TTL.min || turn.ttlSeconds > TURN_TTL.max)) {
    throw new Error(`TURN_TTL_SECONDS must be from ${TURN_TTL.min} to ${TURN_TTL.max}`);
  }
} catch (error) {
  console.error(`Check the settings in .env: ${error.message}`);
  process.exit(1);
}

function send(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    // A token is a credential: never let a cache keep it.
    'Cache-Control': 'no-store',
    ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin, Vary: 'Origin' } : {}),
  });
  response.end(JSON.stringify(body));
}

const TOKEN_PATHS = new Set(['/api/token', '/api/voiceml/token']);

const server = createServer(async (request, response) => {
  let url;
  try {
    url = new URL(request.url ?? '/', 'http://localhost');
  } catch {
    send(response, 400, { error: 'Bad request' });
    return;
  }

  if (request.method !== 'GET' || !TOKEN_PATHS.has(url.pathname)) {
    send(response, 404, { error: 'Not found' });
    return;
  }

  // For the examples only: let the caller pick an identity. See the note above.
  const identity = url.searchParams.get('identity') || 'alice';
  if (!IDENTITY_PATTERN.test(identity)) {
    send(response, 400, { error: 'identity must be 1 to 121 ASCII letters, digits or underscores' });
    return;
  }

  const token = createAccessToken({ ...config, identity });
  const expiresAt = new Date(Date.now() + config.ttlSeconds * 1000).toISOString();
  // Log who got a token, never the token itself.
  console.log(`Issued a token for ${identity}, valid until ${expiresAt}`);

  // TURN credentials cost a relay allocation each, and anyone holding them can
  // relay traffic through your Cloudflare account until they expire: only
  // issue them to authenticated users (see the note at the top).
  let iceServers;
  if (turn) {
    try {
      iceServers = await fetchTurnIceServers(turn);
    } catch (error) {
      // Without them the device still works on networks that allow UDP.
      console.warn(`No TURN credentials for ${identity}: ${error.message}`);
    }
  }
  send(response, 200, { identity, token, expiresAt, ...(iceServers ? { iceServers } : {}) });
});

server.listen(port, host, () => {
  console.log(`Token server on http://${host}:${port}/api/token?identity=alice`);
});
