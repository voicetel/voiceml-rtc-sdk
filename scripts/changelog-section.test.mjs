import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { changelogSection } from './changelog-section.mjs';

const changelog = `# Changelog

Intro.

## [Unreleased]

- Next.

## [1.2.3] - 2026-12-19

Summary, see [below](#moving-from-120) and [the guide](docs/push.md).

### Added

- A thing, from [elsewhere](https://example.invalid/x).

## [1.2.0] - 2026-12-01

- Older.

[1.2.3]: https://example.invalid/compare
`;

test('the entry of a version is its body, without the heading or the next entry', () => {
  const section = changelogSection(changelog, '1.2.3');
  assert.ok(section.startsWith('Summary, see [below](#moving-from-120)'));
  assert.ok(section.endsWith('- A thing, from [elsewhere](https://example.invalid/x).'));
  assert.doesNotMatch(section, /Older|## \[|Next/);
});

test('the last entry stops before the link definitions', () => {
  assert.equal(changelogSection(changelog, '1.2.0'), '- Older.');
});

test('a version is matched exactly', () => {
  assert.equal(changelogSection(changelog, '1.2'), null);
  assert.equal(changelogSection(changelog, '1.2.30'), null);
  assert.equal(changelogSection(changelog, '1.2.3-rc.1'), null);
  assert.equal(changelogSection(changelog, '1x2.3'), null);
});

test('an empty entry is no entry', () => {
  assert.equal(changelogSection('## [2.0.0] - 2027-01-01\n\n## [1.0.0]\n- x\n', '2.0.0'), null);
});

test('with a base, anchors and relative links become absolute, others stay', () => {
  const base = 'https://github.com/voicetel/voiceml-rtc-sdk/blob/v1.2.3/CHANGELOG.md';
  const section = changelogSection(changelog, '1.2.3', { base });
  assert.match(section, /\[below\]\(https:\/\/github\.com\/voicetel\/voiceml-rtc-sdk\/blob\/v1\.2\.3\/CHANGELOG\.md#moving-from-120\)/);
  assert.match(section, /\[the guide\]\(https:\/\/github\.com\/voicetel\/voiceml-rtc-sdk\/blob\/v1\.2\.3\/docs\/push\.md\)/);
  assert.match(section, /\[elsewhere\]\(https:\/\/example\.invalid\/x\)/);
});

test('the version in package.json has an entry in CHANGELOG.md, for the release notes', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const section = changelogSection(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), version);
  assert.ok(section && section.length > 0, `CHANGELOG.md has no entry for ${version}`);
});

test('the command prints the entry, and fails for a version without one', () => {
  const script = fileURLToPath(new URL('./changelog-section.mjs', import.meta.url));
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const found = spawnSync(process.execPath, [script, `v${version}`, 'https://example.invalid/CHANGELOG.md'], { encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  assert.ok(found.stdout.trim().length > 0);
  assert.doesNotMatch(found.stdout, /\]\(#/);
  const missing = spawnSync(process.execPath, [script, '0.0.0-none'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no entry for 0\.0\.0-none/);
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});
