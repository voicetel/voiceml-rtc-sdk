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
    expect(live.map(([name]) => name).sort()).toEqual(['live-call.yml', 'live-platform.yml', 'live-pstn.yml', 'live-push.yml', 'live-register.yml', 'live-safari.yml']);
  });

  it.each(live)('%s reads them in the environment that only main deploys to', (_name, source) => {
    const jobs = all(source, /^ {4}(runs-on): /gm);
    expect(all(source, /^ {4}environment: (.+)$/gm)).toEqual(jobs.map(() => 'live-testing'));
  });
});
