// Verifies that the package a consumer installs is complete: after a build,
// the ESM entry, the CommonJS entry and the type declarations all exist and
// agree, both built entries load cleanly in real Node processes (where
// Vitest's own resolver cannot hide missing extensions), the CommonJS build
// is really CommonJS, and its source maps lead back to the repository's
// source. Skipped when there is no build, so a plain test run stays
// independent of the build step.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = (...parts: string[]) => resolve(root, 'dist', ...parts);
const built = existsSync(entry('esm', 'index.js'));

const require = createRequire(import.meta.url);

describe('the built package', () => {
  it.skipIf(!built)('has the three entries the manifest names', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    expect(existsSync(resolve(root, manifest.module))).toBe(true);
    expect(existsSync(resolve(root, manifest.main))).toBe(true);
    expect(existsSync(resolve(root, manifest.types))).toBe(true);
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
      expect.arrayContaining(['Call', 'Device', 'Emitter', 'ErrorCode', 'SipTransport', 'VERSION', 'VoiceMLError']),
    );
  });

  it.skipIf(!built)('ships type declarations for the entry', () => {
    const declarations = readFileSync(entry('types', 'index.d.ts'), 'utf8');
    expect(declarations).toContain('VERSION');
    expect(declarations).toContain('Device');
    expect(declarations).toContain('Call');
    expect(declarations).toContain('VoiceMLError');
  });

  it.skipIf(!built)('compiles the CommonJS build as CommonJS, not as an ES module', () => {
    const source = readFileSync(entry('cjs', 'index.cjs'), 'utf8');
    // An ES module under a .cjs name fails to load; the test above would
    // have thrown. This pins the shape itself, so a change that reintroduces
    // an export statement is named for what it is.
    expect(source).not.toMatch(/^\s*(export|import)\s/m);
    expect(source).toContain('exports.VERSION');
  });

  it.skipIf(!built)('points every CommonJS source map at a file that exists', () => {
    const map = JSON.parse(readFileSync(entry('cjs', 'index.cjs.map'), 'utf8'));
    expect(map.file).toBe('index.cjs');
    for (const source of map.sources) {
      expect(existsSync(resolve(entry('cjs'), source)), `${source} is missing`).toBe(true);
    }
    const source = readFileSync(entry('cjs', 'index.cjs'), 'utf8');
    expect(source).toMatch(/\/\/# sourceMappingURL=index\.cjs\.map$/);
  });

  it('lists only what a consumer needs', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    expect(manifest.files).toEqual(['dist', 'README.md', 'LICENSE']);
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
