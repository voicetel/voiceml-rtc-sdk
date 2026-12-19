// What the workflows run must not change under a commit that does not change
// them: a tag or a `latest` label can be moved by someone else.

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const directory = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(directory).map((name) => [name, readFileSync(new URL(name, directory), 'utf8')] as const);
const all = (source: string, pattern: RegExp) => [...source.matchAll(pattern)].map(([, value = '']) => value);

describe.each(workflows)('%s', (_name, source) => {
  it('pins every action to a commit and names its version', () => {
    const actions = all(source, /^\s*(?:- )?uses: (.+)$/gm);

    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((action) => !/^[\w./-]+@[\da-f]{40} # v\d+\.\d+\.\d+$/.test(action))).toEqual([]);
  });

  it('pins the runner image', () => {
    const runners = all(source, /^\s*runs-on: (.+)$/gm);

    expect(runners.length).toBeGreaterThan(0);
    expect(runners.filter((runner) => !/^(ubuntu-\d+\.\d+|macos-\d+)$/.test(runner))).toEqual([]);
  });

  it('does not leave the token of the checkout in the working tree', () => {
    expect(all(source, /^\s*persist-credentials: (.+)$/gm)).toEqual(all(source, /uses: actions\/(checkout)@/g).map(() => 'false'));
  });
});

describe('the credentials of the test account', () => {
  const live = workflows.filter(([, source]) => /secrets\.TEST_/.test(source));

  it('are read by the live checks alone', () => {
    expect(live.map(([name]) => name).sort()).toEqual([
      'live-call.yml', 'live-platform.yml', 'live-pstn.yml', 'live-push.yml', 'live-register.yml', 'live-release.yml', 'live-safari.yml',
    ]);
  });

  it.each(live)('%s reads them in the environment that only main and the release tags deploy to', (_name, source) => {
    const jobs = all(source, /^ {4}(runs-on): /gm);
    expect(all(source, /^ {4}environment: (.+)$/gm)).toEqual(jobs.map(() => 'live-testing'));
  });
});

describe('the release acceptance', () => {
  const source = (name: string) => workflows.find(([file]) => file === name)![1];
  const release = source('live-release.yml');

  it('is the one live workflow a release tag starts', () => {
    const tagged = workflows.filter(([, text]) => /^\s+tags: \['v\*'\]$/m.test(text)).map(([name]) => name);
    expect(tagged).toEqual(['live-release.yml']);
  });

  it('runs the live call gate and then the platform matrix as jobs of one run, under the live-tenant group', () => {
    expect(all(release, /^ {2}([\w-]+):$/gm).filter((job) => job !== 'push' && job !== 'workflow_dispatch')).toEqual(
      expect.arrayContaining(['live-call', 'platform-test']),
    );
    expect(release).toMatch(/^ {2}platform-test:\n(?: {4}.*\n)*? {4}needs: live-call$/m);
    expect(release).toMatch(/^concurrency:\n(?:\s*#.*\n)*\s*group: live-tenant\n\s*cancel-in-progress: false$/m);
  });

  it('runs the release set, refuses any ref but the version tag, and records the commit in every job', () => {
    expect(all(release, /^\s+LIVE_ONLY: (.+)$/gm)).toEqual(['release']);
    const jobs = all(release, /^ {4}(runs-on): /gm).length;
    expect(all(release, /if \[ "\$\{GITHUB_REF\}" != "refs\/tags\/v\$\{version\}" \]/g)).toHaveLength(jobs);
    expect(all(release, /test "\$\(git rev-parse HEAD\)" = "\$\{GITHUB_SHA\}"/g)).toHaveLength(jobs);
    expect(all(release, /(GITHUB_STEP_SUMMARY)"$/gm)).toHaveLength(jobs);
  });

  it('names the mode of a PSTN run in its title, which the publish gate reads', () => {
    expect(source('live-pstn.yml')).toMatch(/^run-name: .*\(\$\{\{ inputs\.mode \}\}\)$/m);
  });
});
