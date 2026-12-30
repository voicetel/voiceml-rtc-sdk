// Checks where the server listens: on this machine only, unless HOST says
// otherwise, and that its tokens allow direct calls only when it is told so. Run with `npm test`. Uses made-up credentials only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = `AP${'2'.repeat(32)}`;
const script = fileURLToPath(new URL('./server.mjs', import.meta.url));

// Runs the server's own file, with `listen` replaced so that it reports the
// address it was asked for: a test need not open a port to the network.
const observe = `
  import { Server } from 'node:net';
  Server.prototype.listen = (port, host) => console.log(JSON.stringify({ port, host }));
  await import(process.argv[1]);
`;

// The same without a port: the server answers one request for a token.
const request = `
  import { Server } from 'node:net';
  Server.prototype.listen = function () {
    console.log = () => undefined;
    this.emit('request', { method: 'GET', url: '/api/token?identity=alice' }, {
      writeHead: () => undefined,
      end: (body) => process.stdout.write(body),
    });
  };
  await import(process.argv[1]);
`;

function run(code, environment) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, script], {
    env: {
      PATH: process.env.PATH,
      VOICEML_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
      VOICEML_SIGNING_KEY_SID: `SK${'1'.repeat(32)}`,
      VOICEML_SIGNING_KEY_SECRET: 'not-a-real-secret',
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  return new Promise((resolve) => child.on('close', (status) => resolve({ status, output })));
}

async function listensOn(environment) {
  return JSON.parse((await run(observe, environment)).output);
}

async function outgoingGrant(environment) {
  const { token } = JSON.parse((await run(request, { VOICEML_TWIML_APP_SID: app, ...environment })).output);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).grants.voice.outgoing;
}

test('the server listens on this machine alone by default', async () => {
  assert.deepEqual(await listensOn({}), { port: 3000, host: '127.0.0.1' });
  // An empty HOST= line in .env is not a request for every interface.
  assert.deepEqual(await listensOn({ HOST: '' }), { port: 3000, host: '127.0.0.1' });
});

test('HOST opens it to other machines', async () => {
  assert.deepEqual(await listensOn({ HOST: '0.0.0.0', PORT: '3001' }), { port: 3001, host: '0.0.0.0' });
});

test('tokens allow direct calls only when the setting is on', async () => {
  assert.deepEqual(await outgoingGrant({}), { application_sid: app });
  assert.deepEqual(await outgoingGrant({ VOICEML_ALLOW_DIRECT_CALLS: '' }), { application_sid: app });
  assert.deepEqual(await outgoingGrant({ VOICEML_ALLOW_DIRECT_CALLS: 'false' }), { application_sid: app });
  assert.deepEqual(await outgoingGrant({ VOICEML_ALLOW_DIRECT_CALLS: 'true' }), { application_sid: app, direct: true });
});

test('a direct-call setting that is unclear or incomplete stops the server', async () => {
  assert.equal((await run(request, { VOICEML_TWIML_APP_SID: app, VOICEML_ALLOW_DIRECT_CALLS: 'yes' })).status, 1);
  assert.equal((await run(request, { VOICEML_ALLOW_DIRECT_CALLS: 'true' })).status, 1);
});
