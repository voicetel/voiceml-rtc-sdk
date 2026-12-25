// Every script that can be run as a command must still recognise itself as
// the entry point when the checkout path has a space (the module URL is
// percent-encoded) or when it is invoked through a symlink. Otherwise a
// command can do nothing and exit 0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const temp = mkdtempSync(path.join(os.tmpdir(), 'entry point '));
const linkedRepo = path.join(temp, 'repo link');
symlinkSync(repo, linkedRepo, 'dir');

const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.startsWith('VOICEML_') || key === 'npm_package_version') {
    delete cleanEnv[key];
  }
}
cleanEnv.VOICEML_LIVE_ENV = path.join(temp, 'missing-live.env');

function run(script, { args = [], cwd = temp, env = {} } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    code: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    signal: result.signal,
  };
}

const inRepo = (relative) => path.join(linkedRepo, relative);

test('the live runner and setup fail for missing settings instead of exiting 0 silently', () => {
  const runner = run(inRepo('scripts/live/run.mjs'), { cwd: repo });
  assert.notEqual(runner.code, 0);
  assert.match(runner.output, /Missing VOICEML_ACCOUNT_SID/);

  const setup = run(inRepo('scripts/live/setup.mjs'), { cwd: repo });
  assert.notEqual(setup.code, 0);
  assert.match(setup.output, /Missing VOICEML_ACCOUNT_SID/);
});

test('the changelog printer reports its usage instead of exiting 0 silently', () => {
  const result = run(inRepo('scripts/changelog-section.mjs'), { cwd: repo });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /usage: node scripts\/changelog-section\.mjs/);
});

test('the release guard runs its checks instead of exiting 0 silently', () => {
  const result = run(inRepo('scripts/release-guard.mjs'), { cwd: temp });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Refusing to publish/);
});

test('the runtime support gate runs instead of exiting 0 silently', () => {
  const result = run(inRepo('scripts/runtime-support.mjs'), { cwd: repo });
  assert.notEqual(result.signal, 'SIGTERM');
  assert.notEqual(result.output.trim(), '');
  if (result.code === 0) {
    assert.match(result.output, /OK: the built package/);
  }
});

test('the browser build runs instead of exiting 0 silently when its project is missing', () => {
  const isolated = path.join(temp, 'isolated build');
  mkdirSync(path.join(isolated, 'scripts'), { recursive: true });
  for (const name of ['build-browser.mjs', 'entry-point.mjs']) {
    copyFileSync(path.join(repo, 'scripts', name), path.join(isolated, 'scripts', name));
  }
  symlinkSync(path.join(repo, 'node_modules'), path.join(isolated, 'node_modules'), 'dir');
  const link = path.join(isolated, 'build-browser-link.mjs');
  symlinkSync(path.join(isolated, 'scripts', 'build-browser.mjs'), link);

  const result = run(link, { cwd: isolated });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /build-browser:/);
});

test('the demo server reads its settings instead of exiting 0 silently', () => {
  const result = run(inRepo('demo/serve.mjs'), { cwd: repo, env: { PORT: 'none' } });
  assert.equal(result.code, 1);
  assert.match(result.output, /PORT must be/);
});

test('the check of the pinned versions asks npm instead of exiting 0 silently', () => {
  // A stand-in npm with one other version, so that the test stays offline.
  const bin = path.join(temp, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'npm'), "#!/usr/bin/env node\nconsole.log('[\"0.0.0-none\"]');\n", { mode: 0o755 });
  const result = run(inRepo('scripts/cdn-pins.mjs'), { cwd: repo, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(result.code, 1);
  assert.match(result.output, /README\.md names .*, which is not on npm/);
});

test('the source has no template-file main checks left', () => {
  // Every script, so that a new one cannot bring the old check back.
  const names = ['scripts', 'scripts/live', 'demo'].flatMap((dir) =>
    readdirSync(path.join(repo, dir)).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs')).map((name) => `${dir}/${name}`));
  assert.ok(names.includes('demo/serve.mjs') && names.includes('scripts/live/run.mjs'));
  for (const name of names) {
    const source = readFileSync(path.join(repo, name), 'utf8');
    assert.doesNotMatch(source, /import\.meta\.url ===|pathToFileURL\(process\.argv\[1\]\)|fileURLToPath\(import\.meta\.url\) === process\.argv\[1\]/, name);
  }
});
