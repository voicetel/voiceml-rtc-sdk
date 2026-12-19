import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isEvidence, readReleaseState, releaseProblems, remoteTagCommit, REQUIRED_RUNS, requiresLive } from './release-guard.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const passed = (overrides = {}) => ({ head_sha: HEAD, status: 'completed', conclusion: 'success', display_title: 'Run', ...overrides });

/** A release state with the live acceptance required; `required: []` turns it off. */
function state(overrides = {}) {
  return {
    version: '1.2.3',
    head: HEAD,
    status: '',
    tagsAtHead: 'v1.2.3\n',
    remoteTag: HEAD,
    required: REQUIRED_RUNS,
    runs: {
      'live-release.yml': [passed()],
      'live-safari.yml': [passed()],
      'live-push.yml': [passed()],
      'live-pstn.yml': [passed({ display_title: 'Live call to the telephone network (call)' })],
    },
    ...overrides,
  };
}

test('a clean, tagged commit whose required runs passed on it may be published', () => {
  assert.deepEqual(releaseProblems(state()), []);
});

test('by default the live runs are not required, and the tree and tag checks still are', () => {
  const rest = state({ runs: {} });
  delete rest.required;
  assert.deepEqual(releaseProblems({ ...rest, runs: undefined }), []);
  assert.deepEqual(releaseProblems(state({ required: [], runs: {} })), []);
  const problems = releaseProblems({ ...rest, status: '?? stray\n', tagsAtHead: '', remoteTag: null });
  assert.equal(problems.length, 3);
  assert.match(problems.join('\n'), /not clean[\s\S]*does not carry the tag v1\.2\.3[\s\S]*not on origin/);
});

test('the live acceptance is required only when asked for', () => {
  assert.equal(requiresLive([], {}), false);
  assert.equal(requiresLive(['--require-live'], {}), true);
  assert.equal(requiresLive([], { RELEASE_REQUIRE_LIVE: '1' }), true);
  assert.equal(requiresLive([], { RELEASE_REQUIRE_LIVE: 'true' }), true);
  assert.equal(requiresLive([], { RELEASE_REQUIRE_LIVE: '0' }), false);
  assert.equal(requiresLive([], { RELEASE_REQUIRE_LIVE: '' }), false);
  assert.equal(requiresLive(['--require-liveness'], {}), false);
});

test('a dirty tree is refused, untracked files included', () => {
  const [problem, ...rest] = releaseProblems(state({ status: ' M src/device.ts\n?? src/extra.ts\n' }));
  assert.match(problem, /not clean.*\n M src\/device.ts\n\?\? src\/extra.ts/s);
  assert.deepEqual(rest, []);
});

test('HEAD has to carry exactly v<version>', () => {
  assert.match(releaseProblems(state({ tagsAtHead: '' }))[0], /does not carry the tag v1\.2\.3/);
  assert.match(releaseProblems(state({ tagsAtHead: 'v1.2.30\nv1.2\n' }))[0], /does not carry the tag v1\.2\.3/);
  assert.deepEqual(releaseProblems(state({ tagsAtHead: 'v1.2.3-rc.1\nv1.2.3\n' })), []);
});

test('the tag has to be on origin, at HEAD', () => {
  assert.match(releaseProblems(state({ remoteTag: null }))[0], /not on origin: push it first/);
  assert.match(releaseProblems(state({ remoteTag: OTHER }))[0], new RegExp(`points at ${OTHER}, not at HEAD`));
});

test('every required workflow needs a successful run on HEAD itself', () => {
  for (const { workflow } of REQUIRED_RUNS) {
    const runs = { ...state().runs, [workflow]: [] };
    assert.deepEqual(releaseProblems(state({ runs })), [`No successful run of ${workflow} (${REQUIRED_RUNS.find((each) => each.workflow === workflow).what}) on ${HEAD}`]);
  }
  const elsewhere = { ...state().runs, 'live-release.yml': [passed({ head_sha: OTHER })] };
  assert.equal(releaseProblems(state({ runs: elsewhere })).length, 1);
});

test('a cancelled, failed or unfinished run is never evidence', () => {
  assert.equal(isEvidence(passed(), HEAD), true);
  assert.equal(isEvidence(passed({ conclusion: 'cancelled' }), HEAD), false);
  assert.equal(isEvidence(passed({ conclusion: 'failure' }), HEAD), false);
  assert.equal(isEvidence(passed({ status: 'in_progress', conclusion: null }), HEAD), false);
  assert.equal(isEvidence(passed({ head_sha: OTHER }), HEAD), false);
});

test('only a PSTN run in call mode counts for the PSTN lane', () => {
  const runs = { ...state().runs, 'live-pstn.yml': [passed({ display_title: 'Live call to the telephone network (rehearse)' })] };
  assert.match(releaseProblems(state({ runs }))[0], /live-pstn\.yml \(the PSTN lane in call mode\)/);
});

test('anything that could not be read is a refusal', () => {
  const error = new Error('gh: not found');
  const problems = releaseProblems(state({
    status: error, tagsAtHead: error, remoteTag: error, runs: Object.fromEntries(REQUIRED_RUNS.map(({ workflow }) => [workflow, error])),
  }));
  assert.equal(problems.length, 3 + REQUIRED_RUNS.length);
  assert.ok(problems.every((problem) => problem.startsWith('Could not read')), problems.join('\n'));
});

test('the remote tag is the peeled commit of an annotated tag, or the commit of a lightweight one', () => {
  assert.equal(remoteTagCommit(`${OTHER}\trefs/tags/v1.2.3\n${HEAD}\trefs/tags/v1.2.3^{}\n`, 'v1.2.3'), HEAD);
  assert.equal(remoteTagCommit(`${HEAD}\trefs/tags/v1.2.3\n`, 'v1.2.3'), HEAD);
  assert.equal(remoteTagCommit(`${HEAD}\trefs/tags/v1.2.30\n`, 'v1.2.3'), null);
  assert.equal(remoteTagCommit('', 'v1.2.3'), null);
});

test('the state is read from git and from the runs of each required workflow on HEAD', () => {
  const calls = [];
  const run = (file, args) => {
    calls.push([file, ...args].join(' '));
    if (args[0] === 'rev-parse') return `${HEAD}\n`;
    if (args[0] === 'ls-remote') return `${HEAD}\trefs/tags/v9.9.9\n`;
    if (file === 'gh') return JSON.stringify({ workflow_runs: [passed()] });
    return '';
  };
  const read = readReleaseState({ environment: { npm_package_version: '9.9.9' }, run, live: true });
  assert.equal(read.remoteTag, HEAD);
  assert.deepEqual(Object.keys(read.runs), REQUIRED_RUNS.map(({ workflow }) => workflow));
  assert.equal(read.required, REQUIRED_RUNS);
  assert.ok(calls.includes(`gh api repos/{owner}/{repo}/actions/workflows/live-release.yml/runs?head_sha=${HEAD}&per_page=100`), calls.join('\n'));
  assert.ok(calls.includes('git status --porcelain --untracked-files=all'));
});

test('without the live requirement the runs are not read, so gh is not needed', () => {
  const calls = [];
  const run = (file, args) => {
    calls.push(file);
    if (file === 'gh') throw new Error('gh must not be called');
    if (args[0] === 'rev-parse') return `${HEAD}\n`;
    if (args[0] === 'ls-remote') return `${HEAD}\trefs/tags/v9.9.9\n`;
    if (args[0] === 'tag') return 'v9.9.9\n';
    return '';
  };
  const read = readReleaseState({ environment: { npm_package_version: '9.9.9' }, run });
  assert.deepEqual(read.required, []);
  assert.deepEqual(read.runs, {});
  assert.ok(!calls.includes('gh'));
  assert.deepEqual(releaseProblems(read), []);
});

test('the package publishes only through the guard, and the local gate runs the script tests', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(scripts.prepublishOnly, /^node scripts\/release-guard\.mjs && npm run release:local$/);
  assert.match(scripts['release:local'], /npm run test:scripts/);
});

test('run in a repository without the tag, the guard refuses and exits non-zero', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-guard-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    git('add', 'package.json');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'x');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./release-guard.mjs', import.meta.url))], {
      cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: directory },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to publish/);
    assert.match(result.stderr, /does not carry the tag v1\.2\.3/);
    assert.doesNotMatch(result.stderr, /live-release\.yml/);

    const live = spawnSync(process.execPath, [fileURLToPath(new URL('./release-guard.mjs', import.meta.url)), '--require-live'], {
      cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: directory, GH_TOKEN: '' },
    });
    assert.equal(live.status, 1);
    assert.match(live.stderr, /live-release\.yml/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
