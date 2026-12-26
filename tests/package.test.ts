// Verifies that the package a consumer installs is complete: after a build,
// the ESM entry, the CommonJS entry and the type declarations of each exist
// and agree, both built entries load cleanly in real Node processes (where
// Vitest's own resolver cannot hide missing extensions), the CommonJS build
// is really CommonJS, the source maps carry the source, and the packed
// tarball compiles in TypeScript projects of every kind. Skipped when there
// is no build, so a plain test run stays independent of the build step.

import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = (...parts: string[]) => resolve(root, 'dist', ...parts);
const built = existsSync(entry('esm', 'index.js'));

const require = createRequire(import.meta.url);

/** The files under dist/ whose names end in suffix, as paths relative to it. */
function builtFiles(suffix: string): string[] {
  return readdirSync(entry(), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith(suffix));
}

describe('the built package', () => {
  it.skipIf(!built)('has the entries the manifest names', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const { import: esm, require: cjs, default: fallback } = manifest.exports['.'];
    for (const path of [
      manifest.module, manifest.main, manifest.types,
      esm.types, esm.default, cjs.types, cjs.default, fallback,
    ]) {
      expect(existsSync(resolve(root, path)), `${path} is missing`).toBe(true);
    }
  });

  it('gives each module system declarations of its own kind', () => {
    // TypeScript reads a .d.ts under "type": "module" as an ES module, which
    // a CommonJS project may not import (TS1479). "default" matches anything,
    // so nothing may follow it.
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const conditions = manifest.exports['.'];
    expect(Object.keys(conditions)).toEqual(['import', 'require', 'default']);
    expect(Object.keys(conditions.import)).toEqual(['types', 'default']);
    expect(Object.keys(conditions.require)).toEqual(['types', 'default']);
    expect(conditions.import.types).toMatch(/\.d\.ts$/);
    expect(conditions.require.types).toMatch(/\.d\.cts$/);
  });

  it.skipIf(!built)('answers the same from import and from require', async () => {
    const esm = await import(entry('esm', 'index.js'));
    const cjs = require(entry('cjs', 'index.cjs'));
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(esm).sort());
    expect(cjs.VERSION).toBe(esm.VERSION);
    expect(typeof cjs.Device).toBe('function');
    expect(typeof cjs.Call).toBe('function');
  });

  it.skipIf(!built)('loads cleanly in native Node ESM and CommonJS processes', () => {
    const esmUrl = pathToFileURL(entry('esm', 'index.js')).href;
    const cjsPath = entry('cjs', 'index.cjs');

    const esmOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import * as m from ${JSON.stringify(esmUrl)}; console.log(JSON.stringify(Object.keys(m).sort()));`,
      ],
      { encoding: 'utf8' },
    );
    const cjsOut = execFileSync(
      process.execPath,
      [
        '-e',
        `const m = require(${JSON.stringify(cjsPath)}); console.log(JSON.stringify(Object.keys(m).sort()));`,
      ],
      { encoding: 'utf8' },
    );

    const esmKeys = JSON.parse(esmOut) as string[];
    const cjsKeys = JSON.parse(cjsOut) as string[];

    expect(esmKeys).toEqual(cjsKeys);
    expect(esmKeys).toEqual(
      expect.arrayContaining([
        'Call', 'Device', 'Emitter', 'ErrorCode', 'SipTransport', 'VERSION', 'VoiceMLError',
        'Meeting', 'MeetingError', 'MeetingSession', 'MeetingState',
      ]),
    );
  });

  it.skipIf(!built)('ships type declarations for the entry', () => {
    const declarations = readFileSync(entry('types', 'index.d.ts'), 'utf8');
    expect(declarations).toContain('VERSION');
    expect(declarations).toContain('Device');
    expect(declarations).toContain('Call');
    expect(declarations).toContain('VoiceMLError');
    expect(declarations).toContain('MeetingMedia');
    expect(declarations).toContain('MeetingSession');
    expect(declarations).toContain('MeetingError');
    expect(declarations).toContain('MeetingState');
    expect(readFileSync(entry('types', 'device.d.ts'), 'utf8')).toContain('meeting: MeetingMedia');
    expect(readFileSync(entry('types', 'meeting', 'session.d.ts'), 'utf8')).toContain('class MeetingSession');
    expect(readFileSync(entry('types', 'meeting', 'types.d.ts'), 'utf8')).toContain('interface MeetingRecorder');
    for (const path of [
      entry('types', 'media', 'audio-helper.d.ts'),
      entry('cjs', 'media', 'audio-helper.d.cts'),
    ]) {
      expect(readFileSync(path, 'utf8')).not.toContain('retainRemoteStreams');
    }
  });

  it.skipIf(!built)('compiles the CommonJS build as CommonJS, not as an ES module', () => {
    const source = readFileSync(entry('cjs', 'index.cjs'), 'utf8');
    // An ES module under a .cjs name fails to load; the test above would
    // have thrown. This pins the shape itself, so a change that reintroduces
    // an export statement is named for what it is.
    expect(source).not.toMatch(/^\s*(export|import)\s/m);
    expect(source).toContain('exports.VERSION');
  });

  it.skipIf(!built)('declares the same for CommonJS as for ESM, file for file', () => {
    const names = (dir: string, suffix: string) =>
      builtFiles(suffix).filter((name) => name.startsWith(dir)).map((name) => name.slice(dir.length, -suffix.length)).sort();
    expect(names('cjs/', '.d.cts')).toEqual(names('types/', '.d.ts'));

    for (const name of builtFiles('.d.cts')) {
      const source = readFileSync(entry(name), 'utf8');
      for (const [, specifier] of source.matchAll(/(?:from\s+|import\()["'](\.[^"']+)["']/g)) {
        const target = resolve(dirname(entry(name)), specifier.replace(/\.cjs$/, '.d.cts'));
        expect(specifier, `${name} imports ${specifier}`).toMatch(/\.cjs$/);
        expect(existsSync(target), `${name} imports ${specifier}`).toBe(true);
      }
    }
  });

  it.skipIf(!built)('carries the source in every source map, for src/ is not in the package', () => {
    // One map per compiled module. The browser bundles map many sources each:
    // tests/browser-bundle.test.ts checks theirs.
    const compiled = (name: string) => !name.startsWith('browser/');
    const maps = builtFiles('.map').filter(compiled);
    expect(maps).toHaveLength(builtFiles('.js').filter(compiled).length + builtFiles('.cjs').length);

    for (const name of maps) {
      const map = JSON.parse(readFileSync(entry(name), 'utf8'));
      const script = name.slice(0, -'.map'.length);
      expect(script.endsWith(map.file), `${name} names ${map.file}`).toBe(true);
      expect(readFileSync(entry(script), 'utf8').endsWith(`//# sourceMappingURL=${map.file}.map`)).toBe(true);
      // The text is not compared with src/, which may have changed since the
      // build: a plain test run does not depend on a fresh one.
      expect(map.sources).toEqual([expect.stringMatching(/^(\.\.\/)+src\/.+\.ts$/)]);
      expect(map.sourcesContent).toEqual([expect.stringMatching(/\S/)]);
    }
  });

  it('lists only what a consumer needs', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    expect(manifest.files).toEqual(['dist', 'README.md', 'CHANGELOG.md', 'LICENSE']);
    expect(manifest.peerDependencies).toHaveProperty('sip.js');
    expect(manifest.dependencies).toBeUndefined();
  });

  it('writes explicit .js extensions on every relative import in src/', () => {
    // Node ESM rejects extensionless relative specifiers, and the CJS build
    // rewrites `.js` require targets to `.cjs`. Pin the convention directly so
    // a bare specifier fails with the exact file and line even before a build.
    const srcDir = resolve(root, 'src');
    const bare: string[] = [];
    const relativeSpecifier = /\bfrom\s+(['"])(\.\.?\/[^'"]+)\1/g;

    function scan(dir: string): void {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, item.name);
        if (item.isDirectory()) {
          scan(full);
          continue;
        }
        if (!item.name.endsWith('.ts')) {
          continue;
        }
        const lines = readFileSync(full, 'utf8').split('\n');
        lines.forEach((line, index) => {
          for (const match of line.matchAll(relativeSpecifier)) {
            const spec = match[2];
            if (!spec.endsWith('.js')) {
              bare.push(`${full.slice(root.length + 1)}:${index + 1}: ${spec}`);
            }
          }
        });
      }
    }

    scan(srcDir);
    expect(bare).toEqual([]);
  });
});

describe.skipIf(!built)('the packed package in a TypeScript project', () => {
  const tsc = resolve(root, 'node_modules', 'typescript', 'bin', 'tsc');
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'voiceml-rtc-'));
    const installed = join(dir, 'node_modules', '@voicetel.com', 'voiceml-rtc');
    mkdirSync(installed, { recursive: true });
    symlinkSync(resolve(root, 'node_modules', 'sip.js'), join(dir, 'node_modules', 'sip.js'), 'dir');

    // npm 10 still runs the root prepare script during pack despite
    // --ignore-scripts; that runs build's clean and removes dist/ while other
    // test files read it. Pack a manifest copy without prepare instead.
    const staging = join(dir, 'package');
    mkdirSync(staging);
    for (const name of ['LICENSE', 'README.md', 'CHANGELOG.md']) {
      copyFileSync(resolve(root, name), join(staging, name));
    }
    cpSync(resolve(root, 'dist'), join(staging, 'dist'), { recursive: true });
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    delete manifest.scripts?.prepare;
    writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest));

    const packed = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { cwd: staging, encoding: 'utf8' });
    execFileSync('tar', ['-xzf', join(dir, packed.trim()), '-C', installed, '--strip-components=1']);
  }, 60_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['CommonJS, node16', 'commonjs', { module: 'node16', moduleResolution: 'node16' }],
    ['CommonJS, nodenext', 'commonjs', { module: 'nodenext', moduleResolution: 'nodenext' }],
    ['CommonJS, node10', 'commonjs', { module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' }],
    ['ESM, node16', 'module', { module: 'node16', moduleResolution: 'node16' }],
    ['ESM, nodenext', 'module', { module: 'nodenext', moduleResolution: 'nodenext' }],
    ['ESM, bundler', 'module', { module: 'esnext', moduleResolution: 'bundler' }],
  ])('compiles with its declarations checked: %s', async (name, type, compilerOptions) => {
    const project = join(dir, name.replace(/\W+/g, '-'));
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ type }));
    writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'es2022', lib: ['es2022', 'dom', 'dom.iterable'], types: [],
        strict: true, skipLibCheck: false, noEmit: true, ...compilerOptions,
      },
      files: ['main.ts'],
    }));
    writeFileSync(join(project, 'main.ts'), `
      import {
        Device, ErrorCode, Meeting, MeetingError, MeetingState,
        type Call, type MeetingConnectOptions, type MeetingSession, type SipTransportOptions, type VoiceMLError,
      } from '@voicetel.com/voiceml-rtc';

      const sip: SipTransportOptions = { domain: 'example.vml.voice.tel' };
      const device = new Device('token', { sip });
      // @ts-expect-error per-call processor ownership is internal to Device
      device.audio?.retainRemoteStreams([]);
      device.on('incoming', (call: Call) => call.accept());
      device.on('error', (error: VoiceMLError) => console.error(error.code === ErrorCode.AccessTokenExpired));
      // @ts-expect-error the declarations are found, and are not any
      device.on('notAnEvent', () => undefined);

      const meetingOptions: MeetingConnectOptions = { url: 'https://dash.example', token: 'participant-token' };
      const meetingConnection: Promise<MeetingSession> = Meeting.connect(meetingOptions);
      const meetingState: MeetingState = MeetingState.Connected;
      const meetingError = new MeetingError('unavailable', 'offline', 503);
      void meetingConnection;
      void meetingState;
      void meetingError;
      // @ts-expect-error a meeting error code is one of the stable contract codes
      new MeetingError('not-a-code', 'bad');
    `);

    const errors = await promisify(execFile)(process.execPath, [tsc, '-p', project]).then(
      () => '',
      (failure: { stdout: string }) => failure.stdout,
    );
    expect(errors).toBe('');
  }, 60_000);
});
