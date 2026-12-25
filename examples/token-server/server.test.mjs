// Checks where the server listens: on this machine only, unless HOST says
// otherwise. Run with `npm test`. Uses made-up credentials only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./server.mjs', import.meta.url));

// Runs the server's own file, with `listen` replaced so that it reports the
// address it was asked for: a test need not open a port to the network.
const observe = `
  import { Server } from 'node:net';
  Server.prototype.listen = (port, host) => console.log(JSON.stringify({ port, host }));
  await import(process.argv[1]);
`;

function listensOn(environment) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', observe, script], {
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
  return new Promise((resolve) => child.on('close', () => resolve(JSON.parse(output))));
}

test('the server listens on this machine alone by default', async () => {
  assert.deepEqual(await listensOn({}), { port: 3000, host: '127.0.0.1' });
  // An empty HOST= line in .env is not a request for every interface.
  assert.deepEqual(await listensOn({ HOST: '' }), { port: 3000, host: '127.0.0.1' });
});

test('HOST opens it to other machines', async () => {
  assert.deepEqual(await listensOn({ HOST: '0.0.0.0', PORT: '3001' }), { port: 3001, host: '0.0.0.0' });
});
