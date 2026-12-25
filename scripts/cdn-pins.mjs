// The version the README, the docs and the examples show to users: the CDN
// URLs and the README's version badge. They are what people copy, so they
// may only name a version that is on npm, where the CDNs read it.
//
//   node scripts/cdn-pins.mjs        # npm run release:pins
//
// Asks npm, and fails unless every pin names the same published version. CI
// runs it. The pins do not follow package.json: they move once a release is
// out (docs/release.md, step 4), so a version that is prepared, or never
// released, is not advertised.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export const PACKAGE = '@voicetel.com/voiceml-rtc';

// `<package>@<version>` in a URL or an install command, and the badge.
// Placeholders such as `@<version>` are not pins.
const PIN = /@voicetel\.com\/voiceml-rtc@(\d[^/\s"'`)]+)|badge\/version-([\w.]+(?:--[\w.]+)*)-/g;

/** Every pin in `text`, as versions. A badge writes a hyphen as two. */
export function pinsIn(text) {
  return [...text.matchAll(PIN)].map(([, url, badge]) => url ?? badge.replaceAll('--', '-'));
}

/** Every pin of the tracked README, docs and examples, as `{ path, version }`. */
export function readPins(cwd = root) {
  const paths = execFileSync('git', ['ls-files', '-z', 'README.md', 'docs', 'examples'], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  return paths.flatMap((path) => pinsIn(readFileSync(join(cwd, path), 'utf8')).map((version) => ({ path, version })));
}

/** What is wrong with `pins`, given the versions on npm; empty when nothing is. */
export function pinProblems(pins, published) {
  if (pins.length === 0) return ['No pinned version was found in the README, docs or examples'];
  const problems = pins
    .filter(({ version }) => !published.includes(version))
    .map(({ path, version }) => `${path} names ${version}, which is not on npm`);
  const versions = [...new Set(pins.map(({ version }) => version))];
  if (versions.length > 1) problems.push(`The pins name different versions: ${versions.join(', ')}`);
  return problems;
}

/** The versions of the package on npm. */
function publishedVersions() {
  // npm answers a single version as a string, not a list.
  return [JSON.parse(execFileSync('npm', ['view', PACKAGE, 'versions', '--json'], { cwd: root, encoding: 'utf8' }))].flat();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pins = readPins();
  const problems = pinProblems(pins, publishedVersions());
  if (problems.length > 0) {
    console.error(`${problems.map((problem) => `- ${problem}`).join('\n')}\nSee docs/release.md.`);
    process.exit(1);
  }
  console.log(`${pins.length} pins name ${pins[0].version}, which is on npm.`);
}
