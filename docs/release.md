# Releasing

A release is a version tag on a commit whose acceptance has been verified on
that exact commit. `npm publish` publishes the packed artifact of the checked
out commit, so every check below names the commit SHA it has to have run on.
The version number lives in `src/version.ts`, the change log in
`CHANGELOG.md`.

## 1. Prepare the version

On a claim branch, open a pull request that:

- bumps `src/version.ts` to the release version,
- renames the `[Unreleased]` entry of `CHANGELOG.md` to the version and date,
- changes nothing else.

Regular CI (lint, typecheck, unit tests with coverage, offline RTC
differentials, package checks) has to pass on the branch and again on the
merge.

## 2. Run the live acceptance on the merge SHA

Merge the pull request and note the merge commit SHA. Every live check has to
run on that SHA, and pass. Run the two CI lanes and record their run IDs on
the release task:

```sh
gh workflow run live-call.yml --ref <sha>          # strict full live gate
gh workflow run live-platform.yml --ref <sha>      # device and call matrix
```

The strict full live call gate is the whole check — a blank `only`, never a
report-only or partial run. [rtc-parity.md](rtc-parity.md) explains the
modes; a release needs the strict mode.

The workstation lanes cannot run in hosted CI. Run them on an approved
workstation against the same SHA, and record the evidence (OS and browser
versions, results) on the release task:

- the Safari lane — `gh workflow run live-safari.yml --ref <sha>` from a Mac
  with the Appium tunnel up,
- the push lane — `gh workflow run live-push.yml --ref <sha>` with the
  intended mobile push matrix,
- the PSTN lane — `gh workflow run live-pstn.yml --ref <sha>` with the test
  number.

A release is not complete while any of these remains unrun or unverified:
see CONTRIBUTING.md for the standing rule on recording live evidence.

## 3. Verify the artifact

On the release SHA:

```sh
npm pack --dry-run     # the package lists only what a consumer needs
npm run check:exports  # the package resolves for every TypeScript consumer
```

## 4. Publish

```sh
npm publish
```

`prepublishOnly` runs the local gate first (`release:local`): lint,
typecheck, unit tests, the build, the offline RTC differentials, and the
export checks. A publish of a commit whose local gate fails is refused.

## 5. Tag the release

Tag the verified SHA and push the tag:

```sh
git tag v<version> <sha>
git push origin v<version>
```

The tag triggers the live workflows again (`live-call.yml` and
`live-platform.yml` run on `v*` tag pushes), so the tag carries its own live
run for the record.

## 6. Record the evidence

Post the release task with: the SHA, the run IDs of the two CI lanes, the
workstation evidence, the tag, and the npm publish result. Only then is the
release complete.
