// The gate in front of `npm publish` (prepublishOnly, and the publish
// workflow): the package may be published only from a clean checkout of the
// commit its version tag names.
//
//   node scripts/release-guard.mjs                  # npm run release:check
//   node scripts/release-guard.mjs --require-live   # and the live acceptance
//
// It refuses unless
//   - the working tree is clean, untracked files included: the build reads
//     the tree, not the commit;
//   - HEAD carries the tag v<version>, the version of package.json;
//   - that tag is on origin and points at HEAD there too.
//
// With --require-live (or RELEASE_REQUIRE_LIVE=1 in the environment) it also
// requires every live workflow in REQUIRED_RUNS to have a successful run
// whose headSha is HEAD: the release acceptance (live-release.yml, which the
// tag push starts), the Safari and push lanes, and the PSTN lane in `call`
// mode. The owner deferred live device testing for the public launch,
// so it is an explicit option rather than the default; docs/release.md says
// when to use it.
//
// The runs are read with the GitHub CLI (`gh`), which has to be signed in to
// an account that can read the repository's Actions. Any command that fails
// is a refusal: the gate fails closed. See docs/release.md.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The workflows that must have passed on the release commit, and how a run of each qualifies. */
export const REQUIRED_RUNS = Object.freeze([
  { workflow: 'live-release.yml', what: 'the release acceptance (strict live call gate and platform matrix)' },
  { workflow: 'live-safari.yml', what: 'the Safari lane' },
  { workflow: 'live-push.yml', what: 'the push lane' },
  // live-pstn.yml names its mode in the run's title; only `call` reaches the
  // telephone network.
  { workflow: 'live-pstn.yml', what: 'the PSTN lane in call mode', title: /\(call\)$/ },
]);

/** The commit a tag points at on the remote, from `git ls-remote` output: the peeled one of an annotated tag. */
export function remoteTagCommit(output, tag) {
  const refs = new Map(
    output.split('\n').map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2).map(([sha, ref]) => [ref, sha]),
  );
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/** Whether a workflow run is evidence for `head`: completed, successful, on that very commit. A cancelled run never is. */
export function isEvidence(run, head, { title } = {}) {
  return run.head_sha === head && run.status === 'completed' && run.conclusion === 'success' && (!title || title.test(run.display_title ?? ''));
}

/**
 * Whether the live acceptance is required: the --require-live argument, or
 * RELEASE_REQUIRE_LIVE set to 1 or true. Anything else leaves it off.
 */
export function requiresLive(argv = [], environment = {}) {
  return argv.includes('--require-live') || /^(1|true)$/i.test(environment.RELEASE_REQUIRE_LIVE ?? '');
}

/**
 * Everything that stops a publish. `runs` maps a workflow file to its runs
 * on `head` (GitHub's run objects), or to an Error when they could not be
 * read; it is only read for the workflows in `required`, which is empty
 * unless the live acceptance is required. Answers an empty list when the
 * publish may go ahead.
 */
export function releaseProblems({ version, head, status, tagsAtHead, remoteTag, runs = {}, required = [] }) {
  const tag = `v${version}`;
  const problems = [];
  if (status instanceof Error) problems.push(`Could not read the working tree: ${status.message}`);
  else if (status.trim() !== '') problems.push(`The working tree is not clean; commit or remove:\n${status.trimEnd()}`);
  if (tagsAtHead instanceof Error) problems.push(`Could not read the tags of HEAD: ${tagsAtHead.message}`);
  else if (!tagsAtHead.split('\n').map((each) => each.trim()).includes(tag)) problems.push(`HEAD (${head}) does not carry the tag ${tag}`);
  if (remoteTag instanceof Error) problems.push(`Could not read ${tag} on origin: ${remoteTag.message}`);
  else if (remoteTag === null) problems.push(`The tag ${tag} is not on origin: push it first (git push origin ${tag})`);
  else if (remoteTag !== head) problems.push(`The tag ${tag} on origin points at ${remoteTag}, not at HEAD (${head})`);
  for (const { workflow, what, title } of required) {
    const found = runs[workflow];
    if (found instanceof Error) problems.push(`Could not read the runs of ${workflow}: ${found.message}`);
    else if (!(found ?? []).some((run) => isEvidence(run, head, { title }))) {
      problems.push(`No successful run of ${workflow} (${what}) on ${head}`);
    }
  }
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
 * The workflow runs are read only when `live` is set.
 */
export function readReleaseState({ cwd = process.cwd(), environment = process.env, run = command, live = false } = {}) {
  const version = environment.npm_package_version || JSON.parse(readFileSync(`${cwd}/package.json`, 'utf8')).version;
  const tag = `v${version}`;
  const head = run('git', ['rev-parse', 'HEAD'], cwd).trim();
  const required = live ? REQUIRED_RUNS : [];
  const runs = {};
  for (const { workflow } of required) {
    runs[workflow] = attempt(() => JSON.parse(run('gh', [
      'api', `repos/{owner}/{repo}/actions/workflows/${workflow}/runs?head_sha=${head}&per_page=100`,
    ], cwd)).workflow_runs ?? []);
  }
  return {
    version,
    head,
    status: attempt(() => run('git', ['status', '--porcelain', '--untracked-files=all'], cwd)),
    tagsAtHead: attempt(() => run('git', ['tag', '--points-at', 'HEAD'], cwd)),
    remoteTag: attempt(() => remoteTagCommit(run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], cwd), tag)),
    runs,
    required,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const live = requiresLive(process.argv.slice(2), process.env);
  let problems;
  try {
    problems = releaseProblems(readReleaseState({ live }));
  } catch (error) {
    problems = [`Could not read the release state: ${error.message}`];
  }
  if (problems.length > 0) {
    console.error(`Refusing to publish:\n${problems.map((problem) => `- ${problem}`).join('\n')}\nSee docs/release.md.`);
    process.exit(1);
  }
  console.log(live
    ? 'The release commit is tagged, on origin, clean, and its live acceptance passed.'
    : 'The release commit is tagged, on origin and clean. The live acceptance was not required (--require-live requires it).');
}
