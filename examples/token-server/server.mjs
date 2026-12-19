// A minimal token server for the VoiceML RTC SDK examples.
//
//   GET /api/voiceml/token?identity=alice
//   → 200 { "identity": "alice", "token": "<JWT>", "expiresAt": "2026-…Z" }
//
// Run it with `npm start` after copying .env.example to .env and filling it in.
//
// IMPORTANT: this server hands a token to anyone who asks, for any identity.
// That is fine on your own machine. In a real application, authenticate the
// user first (your session cookie, your login) and derive the identity from
// who they are, never from the request.

import { createServer } from 'node:http';
import { createAccessToken, IDENTITY_PATTERN } from './token.mjs';

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} (see .env.example).`);
    process.exit(1);
  }
  return value;
}

const config = {
  accountSid: required('VOICEML_ACCOUNT_SID'),
  apiKeySid: required('VOICEML_SIGNING_KEY_SID'),
  apiKeySecret: required('VOICEML_SIGNING_KEY_SECRET'),
  // Optional: without it, devices can receive calls but not place them.
  outgoingApplicationSid: process.env.VOICEML_TWIML_APP_SID || undefined,
  ttlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 3600),
};
const port = Number(process.env.PORT || 3000);
// Optional: an origin allowed to call this server from a browser, such as
// http://localhost:8080 for the cdn-script-tag example. The Vite examples
// proxy /api to this server, so they need no CORS.
const allowedOrigin = process.env.ALLOWED_ORIGIN || '';

// Fail at startup, not on the first request, if the settings are wrong.
try {
  createAccessToken({ ...config, identity: 'startup_check' });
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

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');

  if (request.method !== 'GET' || url.pathname !== '/api/voiceml/token') {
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
  send(response, 200, { identity, token, expiresAt });
});

server.listen(port, () => {
  console.log(`Token server on http://localhost:${port}/api/voiceml/token?identity=alice`);
});
