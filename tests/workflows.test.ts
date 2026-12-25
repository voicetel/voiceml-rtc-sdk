// What the workflows run must not change under a commit that does not change
// them: a tag or a `latest` label can be moved by someone else.

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const directory = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(directory).map((name) => [name, readFileSync(new URL(name, directory), 'utf8')] as const);
const all = (source: string, pattern: RegExp) => [...source.matchAll(pattern)].map(([, value = '']) => value);

describe.each(workflows)('%s', (_name, source) => {
  it('pins every action to a commit and names its version', () => {
    // A workflow of this repository (`./.github/workflows/...`) is the commit's own.
    const actions = all(source, /^\s*(?:- )?uses: (.+)$/gm).filter((action) => !/^\.\/\.github\/workflows\/[\w-]+\.yml$/.test(action));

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

describe('the publish', () => {
  const publish = workflows.find(([file]) => file === 'publish.yml')![1];
  const ci = workflows.find(([file]) => file === 'ci.yml')![1];
  const job = publish.slice(publish.indexOf('\n  publish:\n'));

  it('runs the whole of CI first, and publishes only from a version tag', () => {
    expect(ci).toMatch(/^on:\n(?: {2}.*\n|\s*#.*\n)*? {2}workflow_call:$/m);
    expect(publish).toMatch(/^ {2}ci:\n(?: {4}.*\n)*? {4}uses: \.\/\.github\/workflows\/ci\.yml$/m);
    expect(job).toMatch(/^ {4}needs: ci$/m);
    expect(job).toMatch(/^ {4}if: startsWith\(github\.ref, 'refs\/tags\/v'\)$/m);
  });

  it('grants write access to the publish job alone, and reads the npm token there only', () => {
    expect(publish).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(all(job, /^ {6}(contents|packages|id-token): write\b/gm).sort()).toEqual(['contents', 'id-token', 'packages']);
    expect(all(publish, /secrets\.(\w+)/g)).toEqual(['NPM_TOKEN']);
  });

  it('requires the tagged commit to be on main', () => {
    expect(job).toContain('fetch-depth: 0');
    expect(job).toContain('git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main');
    expect(job).toContain('git merge-base --is-ancestor HEAD origin/main');
  });

  it('keeps latest for a new version and gives an older line its own dist-tag', () => {
    // scripts/dist-tag.test.mjs covers the choice. Its failure has to end the
    // run: `|| true` or a default here would publish an old line as latest.
    expect(job).toMatch(/^ {10}dist_tag=\$\(node scripts\/dist-tag\.mjs "\$name" "\$tag"\)$/m);
    expect(all(job, /(dist_tag=)/g)).toHaveLength(1);
  });

  it('checks the version against the tag, gates the publish, and publishes idempotently with provenance', () => {
    expect(job).toContain('src/version.ts');
    expect(job).toContain('node scripts/changelog-section.mjs');
    expect(job).toContain('node scripts/release-guard.mjs');
    expect(job).toMatch(/npm publish "\$TARBALL" --provenance --access public/);
    expect(all(job, /if npm view "(\$\w+)@\$VERSION" version/g)).toEqual(['$NAME', '$GITHUB_NAME']);
    expect(job).toContain("GITHUB_NAME: '@voicetel/voiceml-rtc'");
    expect(job).toContain('gh release create "$GITHUB_REF_NAME"');
    expect(job).not.toContain('actions: read');
  });
});
