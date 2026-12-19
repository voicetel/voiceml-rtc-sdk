// The runtime support gate on the built package (needs npm ci or npm run
// build first), its detectors, the published matrix, and a smoke load of
// both builds and both browser bundles with the built-ins newer than the
// declared minimums removed.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MINIMUMS, POST_FLOOR_BUILTINS, SYNTAX_TARGET, check, electronFor, matrixRows, scanSource, scanSources, scanTrees, shippedTrees,
} from './runtime-support.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

/** A scan of one fixture module. */
const scanOf = (source) => scanSources([{ file: 'fixture.js', source, module: true }]);

test('the gate targets the edition tsconfig.json emits', () => {
  const { compilerOptions } = JSON.parse(read('tsconfig.json'));
  assert.equal(compilerOptions.target, `ES${SYNTAX_TARGET}`);
  for (const config of ['tsconfig.esm.json', 'tsconfig.cjs.json']) {
    assert.equal(JSON.parse(read(config)).compilerOptions.target, undefined, `${config} must inherit the target`);
  }
});

test('the built package and sip.js fit the declared minimum runtimes', () => {
  const trees = shippedTrees();
  assert.deepEqual(check(scanTrees(trees)), []);
  // Each tree was really read: both builds keep the class fields tsc emits
  // at ES2022, and sip.js has files to parse.
  for (const tree of trees.slice(0, 2)) assert.ok(scanTrees([tree]).features.has('public class field'), tree.dir);
  assert.ok(scanTrees([trees[2]]).files > 100);
  // The browser bundles: both files, the IIFE read as a script.
  const browser = scanTrees([trees[3]]);
  assert.equal(browser.files, 2);
  assert.ok(browser.features.has('public class field'));
  assert.equal(trees[3].module('voiceml-rtc.min.js'), false);
  assert.equal(trees[3].module('voiceml-rtc.esm.min.js'), true);
});

test('syntax newer than the target fails to parse', () => {
  assert.throws(() => scanSource('#!/usr/bin/env node\nexport {};'), SyntaxError);
  assert.throws(() => scanSource('export const r = /[\\p{L}--a]/v;'), SyntaxError);
  assert.throws(() => scanSource('using handle = open();'), SyntaxError);
});

test('syntax and APIs newer than the minimums are reported', () => {
  const staticBlock = check(scanOf('export class A { static { A.ready = true; } }'));
  assert.match(staticBlock.join('\n'), /class static block .* needs safari 16\.4/);

  const lookbehind = check(scanOf('export const r = /(?<=a)b/;'));
  assert.match(lookbehind.join('\n'), /regexp lookbehind .* needs safari 16\.4/);

  const findLast = check(scanOf('export const last = [1, 2].findLast((n) => n > 1);'));
  assert.match(findLast.join('\n'), /Array \.findLast\(\) .* needs firefox 104/);

  const groupBy = check(scanOf('export const groups = Object.groupBy([], (x) => x);'));
  assert.match(groupBy.join('\n'), /Object\.groupBy .* needs chromium 117/);

  const resolvers = check(scanOf('export const r = Promise.withResolvers();'));
  assert.ok(resolvers.length > 0);
});

test('literal computed member names are scanned like dotted members', () => {
  const findLast = check(scanOf('export const last = [1, 2][\'findLast\']((n) => n > 1);'));
  assert.match(findLast.join('\n'), /Array \.findLast\(\) .* needs firefox 104/);

  const groupBy = check(scanOf('export const groups = Object[\'groupBy\']([], (x) => x);'));
  assert.match(groupBy.join('\n'), /Object\.groupBy .* needs chromium 117/);

  const dynamic = scanSource('const method = \'findLast\'; export const last = [1, 2][method]((n) => n > 1);');
  assert.equal(dynamic.apis.has('Array .findLast()'), false);
});

test('string-literal RegExp constructors are scanned for syntax features', () => {
  const lookbehind = check(scanOf('export const r = new RegExp(\'(?<=a)b\');'));
  assert.match(lookbehind.join('\n'), /regexp lookbehind .* needs safari 16\.4/);

  const named = scanSource('export const r = RegExp(\'(?<word>a)\');');
  assert.equal(named.syntax.has('regexp named group'), true);

  const shadowed = scanSource('const RegExp = class {}; export const r = new RegExp(\'(?<=a)b\');');
  assert.equal(shadowed.syntax.has('regexp lookbehind'), false);

  const dynamic = scanSource('export const r = new RegExp(pattern);');
  assert.equal(dynamic.syntax.has('regexp lookbehind'), false);
});

test('the remaining runtime-gate limits are documented', () => {
  const docs = read('docs', 'runtime-support.md');
  for (const text of ['dynamic property', 'dynamic regular-expression', 'setSinkId', 'feature detection', 'not executed']) {
    assert.ok(docs.includes(text), `docs/runtime-support.md does not name ${text}`);
  }
});

test('what fits the minimums passes, and a local binding is not the built-in', () => {
  assert.deepEqual(check(scanOf('export class A { x = 1; static y = 2; at(i) { return [this.x].at(i) ?? 0; } }')), []);
  const local = scanSource('const Iterator = class {}; export const i = new Iterator();');
  assert.equal(local.apis.has('Iterator helpers'), false);
  const builtIn = scanSource('export const i = Iterator.from([]);');
  assert.equal(builtIn.apis.has('Iterator helpers'), true);
});

test('Electron lines map to the Chromium they ship', () => {
  assert.equal(electronFor(103), 20);
  assert.equal(electronFor(104), 20);
  assert.equal(electronFor(105), 21);
});

test('the published matrix states the declared minimums', () => {
  const docs = read('docs', 'runtime-support.md');
  const readme = read('README.md');
  for (const row of matrixRows()) {
    assert.ok(docs.includes(row), `docs/runtime-support.md lacks: ${row}`);
    assert.ok(readme.includes(row), `README.md lacks: ${row}`);
  }
  assert.ok(docs.includes(`ES${SYNTAX_TARGET}`));
  assert.equal(MINIMUMS.safari.toFixed(1), '16.0');
});

// Deletes each named built-in, so that the load fails if the package needs one.
const removal = `for (const path of ${JSON.stringify(POST_FLOOR_BUILTINS)}) {
  const parts = path.split('.');
  const name = parts.pop();
  const owner = parts.reduce((object, key) => object?.[key], globalThis);
  if (owner && Object.prototype.hasOwnProperty.call(owner, name)) delete owner[name];
}
if ([].findLast || globalThis.Iterator || Object.groupBy) throw new Error('a post-floor built-in survived');`;

const smoke = `if (typeof m.Device !== 'function' || typeof m.Call !== 'function' || !m.Device.version || m.VERSION !== m.Device.version) {
  throw new Error('the build loaded without its exports');
}
process.stdout.write(JSON.stringify(Object.keys(m).length));`;

test('the ESM build loads without the built-ins newer than the minimums', () => {
  const url = pathToFileURL(join(root, 'dist', 'esm', 'index.js')).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `${removal}\nconst m = await import(${JSON.stringify(url)});\n${smoke}`], {
    cwd: root, encoding: 'utf8',
  });
  assert.ok(Number(out) > 0);
});

test('the CommonJS build loads without the built-ins newer than the minimums', () => {
  const path = join(root, 'dist', 'cjs', 'index.cjs');
  const out = execFileSync(process.execPath, ['--input-type=commonjs', '-e', `${removal}\nconst m = require(${JSON.stringify(path)});\n${smoke}`], {
    cwd: root, encoding: 'utf8',
  });
  assert.ok(Number(out) > 0);
});

test('the IIFE browser bundle runs as a script without the built-ins newer than the minimums', () => {
  // A classic script in a fresh context of a process whose post-floor
  // built-ins are gone: no module system, no require, only the global.
  const path = join(root, 'dist', 'browser', 'voiceml-rtc.min.js');
  const script = `${removal}
const { runInThisContext } = require('node:vm');
runInThisContext(require('node:fs').readFileSync(${JSON.stringify(path)}, 'utf8'), { filename: 'voiceml-rtc.min.js' });
const m = globalThis.VoiceML;
${smoke}`;
  const out = execFileSync(process.execPath, ['--input-type=commonjs', '-e', script], { cwd: root, encoding: 'utf8' });
  assert.ok(Number(out) > 0);
});

test('the ESM browser bundle loads without the built-ins newer than the minimums', () => {
  const url = pathToFileURL(join(root, 'dist', 'browser', 'voiceml-rtc.esm.min.js')).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `${removal}\nconst m = await import(${JSON.stringify(url)});\n${smoke}`], {
    cwd: root, encoding: 'utf8',
  });
  assert.ok(Number(out) > 0);
});
