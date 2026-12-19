// The gate in front of `npm publish` (prepublishOnly, and the publish
// workflow): the package may be published only from a clean checkout of the
// commit its version tag names.
//
//   node scripts/release-guard.mjs   # npm run release:check
//
// It refuses unless
//   - the working tree is clean, untracked files included: the build reads
//     the tree, not the commit;
//   - HEAD carries the tag v<version>, the version of package.json;
//   - that tag is on origin and points at HEAD there too.
//
// See docs/release.md.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The commit a tag points at on the remote, from `git ls-remote` output: the peeled one of an annotated tag. */
export function remoteTagCommit(output, tag) {
  const refs = new Map(
    output.split('\n').map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2).map(([sha, ref]) => [ref, sha]),
  );
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/**
 * Everything that stops a publish. Answers an empty list when the publish
 * may go ahead.
 */
export function releaseProblems({ version, head, status, tagsAtHead, remoteTag }) {
  const tag = `v${version}`;
  const problems = [];
  if (status instanceof Error) problems.push(`Could not read the working tree: ${status.message}`);
  else if (status.trim() !== '') problems.push(`The working tree is not clean; commit or remove:\n${status.trimEnd()}`);
  if (tagsAtHead instanceof Error) problems.push(`Could not read the tags of HEAD: ${tagsAtHead.message}`);
  else if (!tagsAtHead.split('\n').map((each) => each.trim()).includes(tag)) problems.push(`HEAD (${head}) does not carry the tag ${tag}`);
  if (remoteTag instanceof Error) problems.push(`Could not read ${tag} on origin: ${remoteTag.message}`);
  else if (remoteTag === null) problems.push(`The tag ${tag} is not on origin: push it first (git push origin ${tag})`);
  else if (remoteTag !== head) problems.push(`The tag ${tag} on origin points at ${remoteTag}, not at HEAD (${head})`);
  return problems;
}

function attempt(read) {
  try {
    return read();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function command(file, args, cwd) {
  return execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Reads the state `releaseProblems` judges, from the repository at `cwd`.
 */
export function readReleaseState({ cwd = process.cwd(), environment = process.env, run = command } = {}) {
  const version = environment.npm_package_version || JSON.parse(readFileSync(`${cwd}/package.json`, 'utf8')).version;
  const tag = `v${version}`;
  const head = run('git', ['rev-parse', 'HEAD'], cwd).trim();
  return {
    version,
    head,
    status: attempt(() => run('git', ['status', '--porcelain', '--untracked-files=all'], cwd)),
    tagsAtHead: attempt(() => run('git', ['tag', '--points-at', 'HEAD'], cwd)),
    remoteTag: attempt(() => remoteTagCommit(run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], cwd), tag)),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let problems;
  try {
    problems = releaseProblems(readReleaseState());
  } catch (error) {
    problems = [`Could not read the release state: ${error.message}`];
  }
  if (problems.length > 0) {
    console.error(`Refusing to publish:\n${problems.map((problem) => `- ${problem}`).join('\n')}\nSee docs/release.md.`);
    process.exit(1);
  }
  console.log('The release commit is tagged, on origin and clean.');
}
