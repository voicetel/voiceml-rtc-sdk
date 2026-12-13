// Verifies that the package a consumer installs is complete: after a build,
// the ESM entry, the CommonJS entry and the type declarations all exist and
// agree, the CommonJS build is really CommonJS, and its source maps lead
// back to the repository's source. Skipped when there is no build, so a
// plain test run stays independent of the build step.

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    expect(cjs).toEqual({ ...esm, default: cjs.default ?? esm.default });
    expect(cjs.VERSION).toBe(esm.VERSION);
  });

  it.skipIf(!built)('ships type declarations for the entry', () => {
    const declarations = readFileSync(entry('types', 'index.d.ts'), 'utf8');
    expect(declarations).toContain('VERSION');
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
});
