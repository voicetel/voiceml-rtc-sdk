// The CHANGELOG.md entry of one version, without its heading: the notes of
// the GitHub Release the publish workflow creates.
//
//   node scripts/changelog-section.mjs <version> [<base URL>]
//
// Prints the entry. With a base URL (the CHANGELOG.md of the tag on GitHub,
// as the workflow passes it), links within the changelog (`#anchor`) and
// relative links (`docs/x.md`) are made absolute, so that they still lead
// somewhere from the release page. Fails when CHANGELOG.md has no
// `## [<version>]` entry, or an empty one, so that a version is never
// released without its notes.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The body of the `## [version]` entry of `changelog`, trimmed; null when
 * there is none or it is empty. `base` is the URL of the changelog itself.
 */
export function changelogSection(changelog, version, { base } = {}) {
  const lines = changelog.split(/\r?\n/);
  const heading = new RegExp(`^## \\[${escape(version)}\\](?:\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^## /.test(line));
  // Link reference definitions at the end of the file are not part of the entry.
  const body = (end === -1 ? rest : rest.slice(0, end)).filter((line) => !/^\[[^\]]+\]:\s/.test(line)).join('\n').trim();
  if (!body) return null;
  if (!base) return body;
  return body.replace(/\]\(([^)\s]+)\)/g, (link, target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) return link;
    return `](${new URL(target, base).href})`;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2]?.replace(/^v/, '');
  if (!version) {
    console.error('usage: node scripts/changelog-section.mjs <version> [<base URL>]');
    process.exit(2);
  }
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const section = changelogSection(changelog, version, { base: process.argv[3] });
  if (section === null) {
    console.error(`CHANGELOG.md has no entry for ${version}`);
    process.exit(1);
  }
  process.stdout.write(`${section}\n`);
}
