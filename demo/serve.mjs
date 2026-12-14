// Serves the demo page on localhost, with the built package and sip.js
// beside it. Only those three directories are served.
//
// Browsers give a page the microphone over HTTPS or on localhost, which is
// why this listens on the loopback address alone.

import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { integerSetting } from '../scripts/live-support.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = integerSetting(process.env.PORT, 'PORT', { min: 1, max: 65_535, fallback: 8080 });
const served = ['demo', 'dist', join('node_modules', 'sip.js', 'lib')];
const types = { '.html': 'text/html', '.js': 'text/javascript', '.map': 'application/json' };

if (!existsSync(join(root, 'dist', 'esm', 'index.js'))) {
  console.error('There is no build. Run `npm run build` first.');
  process.exit(1);
}

// The file a request names, or undefined when it is not one of those served.
function resolveFile(url) {
  let path;
  try {
    path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
  } catch {
    return undefined;
  }

  const file = join(root, path === '/demo/' ? '/demo/index.html' : path);
  if (file.includes('\0') || !existsSync(file) || !statSync(file).isFile()) {
    return undefined;
  }

  const real = realpathSync(file);
  return served.some((dir) => existsSync(join(root, dir)) && real.startsWith(realpathSync(join(root, dir)) + sep))
    ? real
    : undefined;
}

createServer((request, response) => {
  if (request.url === '/') {
    response.writeHead(302, { Location: '/demo/' }).end();
    return;
  }

  const file = resolveFile(request.url ?? '/');
  if (!file) {
    response.writeHead(404).end('Not found');
    return;
  }

  response.writeHead(200, {
    'Content-Type': `${types[extname(file)] ?? 'application/octet-stream'}; charset=utf-8`,
    'Cache-Control': 'no-store',
  });
  createReadStream(file).pipe(response);
}).listen(port, '127.0.0.1', () => {
  console.log(`Demo page: http://localhost:${port}/demo/`);
});
