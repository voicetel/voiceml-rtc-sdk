import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./server.mjs', import.meta.url));
const environment = {
  PATH: process.env.PATH,
  VOICEML_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
  VOICEML_SIGNING_KEY_SID: `SK${'1'.repeat(32)}`,
  VOICEML_SIGNING_KEY_SECRET: 'not-a-real-secret',
};

async function availablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function startServer(port) {
  const child = spawn(process.execPath, [script], {
    env: { ...environment, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('Token server on')) resolve();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (!output.includes('Token server on')) {
        reject(new Error(`Token server exited before listening (${code})`));
      }
    });
  });
  return { child, ready };
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

test('a malformed request URL gets 400 and the server stays available', async () => {
  const port = await availablePort();
  const { child, ready } = startServer(port);
  try {
    await ready;
    assert.equal((await get(port, '//')).status, 400);

    const response = await get(port, '/api/token?identity=alice');
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).identity, 'alice');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
});
