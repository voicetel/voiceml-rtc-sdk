// The browser bundles in dist/browser (scripts/build-browser.mjs): each one
// loads on its own, with sip.js inside and nothing to resolve, exposes the
// same API as the package, opens with the licence notices, maps back to the
// sources, and stays inside its size budget. Skipped when there is no build.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain ES module without declarations.
import { BUNDLES, GLOBAL_NAME, SIZE_BUDGET } from '../scripts/build-browser.mjs';
// @ts-expect-error: a plain ES module without declarations.
import { pinsIn } from '../scripts/cdn-pins.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (path: string) => resolve(root, path);
const built = existsSync(at(BUNDLES.iife)) && existsSync(at(BUNDLES.esm));
const manifest = JSON.parse(readFileSync(at('package.json'), 'utf8'));
const read = (path: string) => readFileSync(at(path), 'utf8');

/** The IIFE bundle run in a fresh context: no require, no process, no module system. */
function loadIife(): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.self = context;
  runInNewContext(read(BUNDLES.iife), context, { filename: BUNDLES.iife });
  return context[GLOBAL_NAME] as Record<string, unknown>;
}

describe('the browser bundles', () => {
  it('are named by the manifest', () => {
    expect(manifest.unpkg).toBe(`./${BUNDLES.iife}`);
    expect(manifest.jsdelivr).toBe(`./${BUNDLES.iife}`);
    expect(manifest.exports['./browser']).toEqual({ types: './dist/types/index.d.ts', default: `./${BUNDLES.esm}` });
    // The main entries still leave sip.js to the application.
    expect(manifest.peerDependencies['sip.js']).toBeDefined();
    expect(manifest.dependencies?.['sip.js']).toBeUndefined();
  });

  it('are what the CDN URLs in the README and the browser-bundle guide load', () => {
    // The version is the published one, not package.json's: scripts/cdn-pins.mjs.
    const [version] = pinsIn(read('README.md'));
    const cdn = `https://cdn.jsdelivr.net/npm/@voicetel.com/voiceml-rtc@${version}/${BUNDLES.iife}`;
    expect(read('README.md')).toContain(`badge/version-${version}-blue`);
    for (const path of ['README.md', 'docs/browser-bundle.md']) {
      expect(read(path), path).toContain(`<script src="${cdn}"></script>`);
    }
    const moduleCdn = `https://unpkg.com/@voicetel.com/voiceml-rtc@${version}/${BUNDLES.esm}`;
    expect(read('docs/browser-bundle.md')).toContain(moduleCdn);
  });

  it.skipIf(!built)('set the global from a script, in a fresh context, with the package API', async () => {
    const api = loadIife();
    const esm = await import(at('dist/esm/index.js'));
    expect(typeof api.Device).toBe('function');
    expect(typeof api.Call).toBe('function');
    expect(typeof api.Meeting).toBe('function');
    expect(typeof api.MeetingSession).toBe('function');
    expect(typeof api.MeetingError).toBe('function');
    expect(api.MeetingState).toMatchObject({
      Idle: 'idle', Connecting: 'connecting', Connected: 'connected', Reconnecting: 'reconnecting', Closed: 'closed',
    });
    expect(api.VERSION).toBe(manifest.version);
    expect((api.Device as { version: string }).version).toBe(manifest.version);
    expect(Object.keys(api).sort()).toEqual(Object.keys(esm).sort());
  });

  it.skipIf(!built)('load as an ES module in a fresh process, with the package API', () => {
    const url = pathToFileURL(at(BUNDLES.esm)).href;
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); console.log(JSON.stringify({ keys: Object.keys(m).sort(), version: m.Device.version, call: typeof m.Call, meeting: typeof m.Meeting }));`],
      { cwd: root, encoding: 'utf8' },
    );
    const { keys, version, call, meeting } = JSON.parse(out);
    expect(version).toBe(manifest.version);
    expect(call).toBe('function');
    expect(meeting).toBe('function');
    expect(keys).toContain('Device');
    expect(keys).toEqual(expect.arrayContaining(['Meeting', 'MeetingError', 'MeetingSession', 'MeetingState']));
    expect(keys).toEqual(Object.keys(loadIife()).sort());
  });

  it.skipIf(!built)('carry sip.js inside and import nothing', () => {
    for (const path of Object.values(BUNDLES) as string[]) {
      const source = read(path);
      expect(source, path).not.toMatch(/\bimport\s*\(|\brequire\s*\(|^import\s|\bfrom\s*["']sip\.js["']/m);
      // sip.js's user agent string is in the bundle.
      expect(source, path).toContain('SIP.js/');
    }
  });

  it.skipIf(!built)('open with the package licence and the sip.js MIT notice, in full', () => {
    const sip = JSON.parse(read('node_modules/sip.js/package.json'));
    // Each line of a licence, as the banner comments it.
    const lines = (text: string) => text.trim().split('\n').map((line) => ` * ${line}`.trimEnd());
    for (const path of Object.values(BUNDLES) as string[]) {
      const head = read(path).split('*/')[0];
      expect(head.startsWith('/*!'), path).toBe(true);
      expect(head).toContain(`${manifest.name} ${manifest.version}`);
      expect(head).toContain(`sip.js ${sip.version}`);
      expect(head).toContain(lines(read('LICENSE')).join('\n'));
      expect(head).toContain(lines(read('node_modules/sip.js/LICENSE.md')).join('\n'));
      expect(head).toContain('Copyright (c) 2020 Junction Networks');
      expect(head).toContain('Commons Clause');
    }
  });

  it.skipIf(!built)('map back to the TypeScript sources and to sip.js', () => {
    for (const path of Object.values(BUNDLES) as string[]) {
      const name = path.split('/').pop();
      expect(read(path).trimEnd().endsWith(`//# sourceMappingURL=${name}.map`), path).toBe(true);
      const map = JSON.parse(read(`${path}.map`));
      expect(map.sources.some((source: string) => /(^|\/)src\/device\.ts$/.test(source)), path).toBe(true);
      expect(map.sources.some((source: string) => source.includes('node_modules/sip.js/')), path).toBe(true);
      expect(map.sourcesContent?.length).toBe(map.sources.length);
    }
  });

  it.skipIf(!built)('stay inside the size budget', () => {
    for (const path of Object.values(BUNDLES) as string[]) {
      const bytes = readFileSync(at(path));
      expect(bytes.length, `${path} minified`).toBeLessThanOrEqual(SIZE_BUDGET.minified);
      expect(gzipSync(bytes, { level: 9 }).length, `${path} gzipped`).toBeLessThanOrEqual(SIZE_BUDGET.gzipped);
    }
  });
});
