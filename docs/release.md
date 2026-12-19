# Releasing

A release is a version tag on a commit whose acceptance has been verified on
that exact commit, and an npm package published from that commit. Every check
below names the commit it ran on (its `headSha`), and only a successful run
whose `headSha` is the tagged commit counts. `npm publish` refuses anything
else (`scripts/release-guard.mjs`, run by `prepublishOnly`).

The order is: prepare the version, merge, **tag**, run the live acceptance on
the tag, verify, **then** publish. The tag comes first because the live runs
are started from it and the publish gate checks them against it.

## 0. One-time setting (repository owner)

The `live-testing` environment has to accept deployments from the release
tags as well as from `main`; until it does, every run on a tag is refused
when its job requests the environment. Add a tag rule `v*` to its deployment
policy:

```sh
gh api -X POST repos/voicetel/voiceml-rtc-sdk/environments/live-testing/deployment-branch-policies \
  -f name='v*' -f type=tag
```

and check that the policy lists `main` (branch) and `v*` (tag) and nothing
else:

```sh
gh api repos/voicetel/voiceml-rtc-sdk/environments/live-testing/deployment-branch-policies
```

## 1. Prepare the version

On a claim branch, open a pull request that:

- sets the release version in every place that carries it, which
  `tests/docs.test.ts` requires to agree: `package.json` and
  `package-lock.json` (both its `version` and `packages[""].version`;
  `npm version <version> --no-git-tag-version` sets the three), `src/version.ts`,
  and the version badge of `README.md`,
- renames the `[Unreleased]` entry of `CHANGELOG.md` to the version and date,
- changes nothing else.

Regular CI (lint, typecheck, unit tests with coverage, the script tests,
offline RTC differentials, package checks) has to pass on the branch and
again on the merge.

## 2. Tag the merge commit

Merge the pull request and note the merge commit SHA. Hold further merges to
`main` until the release is published, then tag that SHA and push the tag:

```sh
git fetch origin
git tag v<version> <sha>
git push origin v<version>
```

A tag is never moved. If the acceptance below fails on it, the version is not
released: fix the failure on `main` and release the next version.

## 3. Run the live acceptance on the tag

The tag push starts **Live release acceptance** (`live-release.yml`). It
refuses any ref but the tag `v<version>` of the `package.json` it checks out,
and runs, as jobs of one run:

1. the strict live call gate, in the `release` set: every live call check
   except the device-only modes (`phone-tokens`, `phone-key-cleanup`,
   `phone-call`), with the live  differential, which fails the run when
   the `TWILIO_CREDS_FILE` secret is missing ([rtc-parity.md](rtc-parity.md)
   explains the modes; a release needs this strict set, never a report-only
   or partial run);
2. then the platform test matrix on the web driver.

Each job writes `Tag v<version>, commit <sha>` to the run's summary. Being
jobs of one run, the two hold the `live-tenant` concurrency group from the
first to the last, so no other live run is interleaved between them.

Then dispatch the other lanes **on the tag**. `--ref` takes a branch or a
tag, never a bare SHA, and a dispatch on `main` tests whatever `main` is
when the run starts, so always dispatch on the tag:

```sh
gh workflow run live-safari.yml --ref v<version>             # Safari, on a hosted macOS runner
gh workflow run live-push.yml --ref v<version>               # push wake, Android emulator on a hosted Linux runner
gh workflow run live-pstn.yml --ref v<version> -f mode=call  # one call to the telephone network
```

All three run on GitHub-hosted runners (`macos-26` and `ubuntu-26.04`); none
needs a workstation. Record on the release task the run ID of each, with its
OS and browser versions and results.

### Checking a run

For each run, check that it ran on the tagged commit and succeeded:

```sh
gh run view <run-id> --json headSha,headBranch,event,conclusion
git rev-parse v<version>^{commit}
```

`headSha` has to equal the tag's commit and `conclusion` has to be
`success`. **A cancelled run is never evidence**, nor is a failed or
unfinished one. All live workflows share the `live-tenant` concurrency group,
and GitHub keeps at most one pending run per group: a newer pending run (a
merge to `main` that starts the platform matrix, or the nightly live call
check at 05:30 UTC) cancels an older pending one. A release run that shows
`cancelled` was displaced, not failed; rerun it (`gh run rerun <run-id>`),
which keeps its commit. Holding merges during the release keeps pushes from
displacing it.

## 4. Verify the artifact

On a clean checkout of the tag:

```sh
git checkout v<version>
npm ci
npm pack --dry-run     # the package lists only what a consumer needs
npm run check:exports  # the package resolves for every TypeScript consumer
npm run release:check  # the publish gate below, without publishing
```

## 5. Publish

From that same clean checkout of the tag:

```sh
npm publish
```

`prepublishOnly` first runs the publish gate (`npm run release:check`,
`scripts/release-guard.mjs`), which refuses unless:

- the working tree is clean, untracked files included;
- HEAD carries the tag `v<version>` of `package.json`;
- that tag is on `origin` and points at HEAD there too;
- `live-release.yml`, `live-safari.yml`, `live-push.yml` and `live-pstn.yml`
  (in `call` mode, which its run title names) each have a successful run
  whose `headSha` is HEAD.

It reads the runs with the GitHub CLI, so `gh` has to be signed in with
read access to the repository's Actions; anything it cannot read is a
refusal. Then it runs the local gate (`release:local`): lint, typecheck,
unit tests, the script tests (`test:scripts`: the runtime-support gate, the
live-check, sweep and orchestrator tests and the offline RTC differentials),
the build, and the export checks. A publish of a commit that fails either
gate is refused.

## 6. Record the evidence

Post the release task with: the tag and its commit SHA, the run ID of
`live-release.yml` and of each lane with its `headSha`, the lane evidence,
and the npm publish result. Only then is the release complete.
