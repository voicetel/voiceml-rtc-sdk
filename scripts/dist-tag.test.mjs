import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./dist-tag.mjs', import.meta.url));

/** Runs the command with an `npm` that prints `stdout` and ends with `status`. */
function distTag(t, version, { stdout = '', status = 0 }) {
  const bin = mkdtempSync(join(tmpdir(), 'dist-tag-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exitCode = ${status};\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [script, '@example/package', version], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  return { ...run, tag: run.stdout.trim() };
}

const latest = (version) => ({ stdout: JSON.stringify(version) });

test('a newer version is latest, in either form npm prints', (t) => {
  assert.equal(distTag(t, '0.10.0', latest('0.9.3')).tag, 'latest');
  assert.equal(distTag(t, '0.10.0', latest(['0.9.3'])).tag, 'latest');
  assert.equal(distTag(t, '1.0.0', latest('1.0.0-rc.1')).tag, 'latest');
});

test('a rerun after npm took the version keeps latest', (t) => {
  assert.equal(distTag(t, '0.9.0', latest('0.9.0')).tag, 'latest');
});

test('a release of an older line gets the tag of its line', (t) => {
  assert.equal(distTag(t, '0.7.5', latest('0.8.1')).tag, 'release-0.7');
  assert.equal(distTag(t, '0.8.9', latest('0.8.10')).tag, 'release-0.8');
  assert.equal(distTag(t, '1.9.9', latest('2.0.0')).tag, 'release-1.9');
});

test('a pre-release is next, whatever npm says', (t) => {
  assert.equal(distTag(t, '1.2.0-rc.1', { status: 1 }).tag, 'next');
});

test('the first version of a package npm does not have is latest', (t) => {
  assert.equal(distTag(t, '0.1.0', { stdout: '{"error":{"code":"E404","summary":"Not Found"}}', status: 1 }).tag, 'latest');
});

test('no tag is guessed when npm does not answer', (t) => {
  for (const answer of [
    { stdout: '{"error":{"code":"ECONNREFUSED","summary":"no registry"}}', status: 1 },
    { status: 1 },
    { status: 0 },
    latest(null),
    latest([]),
    latest('garbage'),
  ]) {
    const { status, tag, stderr } = distTag(t, '0.7.5', answer);
    assert.equal(status, 1, JSON.stringify(answer));
    assert.equal(tag, '');
    assert.match(stderr, /^dist-tag: /);
  }
});

test('a version or a package that is not given is refused', (t) => {
  assert.equal(distTag(t, 'v1', latest('1.0.0')).status, 1);
  assert.equal(spawnSync(process.execPath, [script, '@example/package']).status, 1);
});
