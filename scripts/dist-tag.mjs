// The npm dist-tag a release goes out under, for the publish workflow.
//
//   node scripts/dist-tag.mjs <package> <version>
//
// Prints one of
//   - next, for a pre-release;
//   - latest, for a version that is not older than npm's latest, or the
//     first version of a package npm does not have. A rerun after npm took
//     the version finds it as latest already, and keeps it;
//   - release-<major>.<minor>, for a release of an older line, so that
//     `npm install` does not go back to it.
//
// Fails when npm cannot say what latest is: guessing latest could move it
// backwards. It has no other use, so it always runs, and never counts itself
// as imported: an empty answer would be a wrong one.

import { spawnSync } from 'node:child_process';

function fail(message) {
  console.error(`dist-tag: ${message}`);
  process.exit(1);
}

/** The three numbers of a version, and whether it is a pre-release. */
function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/.exec(version);
  if (!match) fail(`not a version: ${version}`);
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] !== undefined };
}

function isOlder(version, than) {
  const index = version.numbers.findIndex((number, each) => number !== than.numbers[each]);
  return index !== -1 && version.numbers[index] < than.numbers[index];
}

/** npm's latest version of the package; null when npm does not have the package. */
function latestOnNpm(name) {
  const { status, stdout, stderr, error } = spawnSync('npm', ['view', name, 'dist-tags.latest', '--json'], { encoding: 'utf8' });
  if (error) fail(`could not run npm: ${error.message}`);
  let answer;
  try {
    answer = JSON.parse(stdout);
  } catch {
    fail(`npm did not say what the latest ${name} is (exit ${status}): ${stderr.trim() || 'no answer'}`);
  }
  if (status !== 0) {
    if (answer?.error?.code === 'E404') return null;
    fail(`npm did not say what the latest ${name} is: ${answer?.error?.summary ?? stderr.trim()}`);
  }
  // Depending on its version, npm prints the string or a list of it.
  const [latest] = [answer].flat();
  if (typeof latest !== 'string') fail(`npm names no latest version of ${name}`);
  return latest;
}

const [name, version] = process.argv.slice(2);
if (!name || !version) fail('usage: node scripts/dist-tag.mjs <package> <version>');

const candidate = parse(version);
if (candidate.prerelease) {
  console.log('next');
} else {
  const latest = latestOnNpm(name);
  const older = latest !== null && isOlder(candidate, parse(latest));
  console.log(older ? `release-${candidate.numbers[0]}.${candidate.numbers[1]}` : 'latest');
}
