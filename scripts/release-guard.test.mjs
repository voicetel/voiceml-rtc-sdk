import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readReleaseState, releaseProblems, remoteTagCommit } from './release-guard.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** A release state. */
function state(overrides = {}) {
  return {
    version: '1.2.3',
    head: HEAD,
    status: '',
    tagsAtHead: 'v1.2.3\n',
    remoteTag: HEAD,
    ...overrides,
  };
}

test('a clean, tagged commit on origin may be published', () => {
  assert.deepEqual(releaseProblems(state()), []);
});

test('the tree and tag checks hold', () => {
  const problems = releaseProblems(state({ status: '?? stray\n', tagsAtHead: '', remoteTag: null }));
  assert.equal(problems.length, 3);
  assert.match(problems.join('\n'), /not clean[\s\S]*does not carry the tag v1\.2\.3[\s\S]*not on origin/);
});

test('a dirty tree is refused, untracked files included', () => {
  const [problem, ...rest] = releaseProblems(state({ status: ' M src/device.ts\n?? src/extra.ts\n' }));
  assert.match(problem, /not clean.*\n M src\/device.ts\n\?\? src\/extra.ts/s);
  assert.deepEqual(rest, []);
});
