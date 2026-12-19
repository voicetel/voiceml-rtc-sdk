# Releasing

A release is a version tag on a commit of `main`. Pushing the tag starts the
**Publish** workflow (`.github/workflows/publish.yml`), which runs the whole
of CI on the tagged commit and then, from a clean checkout of that commit:

1. checks that the tag, `package.json`, `package-lock.json` and
   `src/version.ts` name the same version, and that `CHANGELOG.md` has an
   entry for it;
2. runs the publish gate (`scripts/release-guard.mjs`): the working tree is
   clean, untracked files included, HEAD carries the tag `v<version>`, and the
   tag is on `origin` at that commit;
3. packs the package once, and publishes that tarball to npm as
   `@voicetel.com/voiceml-rtc` with
   [provenance](https://docs.npmjs.com/generating-provenance-statements);
4. publishes the same files to GitHub Packages as `@voicetel/voiceml-rtc`
   (GitHub Packages takes only the repository owner's scope, so the name is
   changed in a copy of `package.json` at publish time; nothing in the
   repository changes);
5. creates the GitHub Release `v<version>` with the version's `CHANGELOG.md`
   entry as its notes, and attaches the [browser bundles](browser-bundle.md)
   with their source maps, the npm tarball, and a `SHA256SUMS` file.

Each publishing step skips what is already published, so rerunning a failed
run (`gh run rerun <run-id> --failed`) finishes a release that stopped half
way, and a duplicate run does nothing.

The live acceptance (the live call gate, the platform matrix, and the Safari,
push and PSTN lanes) is **not** required by default: the owner deferred live
device testing for the public launch. It stays available as an explicit gate:
see [Requiring the live acceptance](#requiring-the-live-acceptance).

## 0. One-time setting (repository owner)

### The npm token: `NPM_TOKEN`

The workflow publishes to npm with the `NPM_TOKEN` repository secret. The
package is in the `@voicetel.com` scope, the same scope and npm account (or
organization) that publishes the Node SDK, `@voicetel.com/voiceml`.

1. Sign in at [npmjs.com](https://www.npmjs.com) as a user who can publish to
   the `@voicetel.com` scope: an owner of the scope, or a member of the
   organization with write access to its packages.
2. Under **Access Tokens**, choose **Generate New Token** and then
   **Granular Access Token**, with:
   - **Packages and scopes**: permission **Read and write**, for **All
     packages** or for the scope `@voicetel.com`. The first publish creates
     the package, so a token limited to packages that already exist cannot
     make it.
   - **Organizations**: no access; publishing needs none.
   - **Bypass two-factor authentication** turned on, if the account or the
     scope requires 2FA for publishing: a workflow cannot answer a 2FA
     prompt.
   - An expiration date. npm limits how long a token with write access can
     live: note the date, and renew the secret before it, or move to trusted
     publishing (below), which needs no token at all.
3. Add it to the repository, which prompts for the value so that it never
   appears in the shell history:

   ```sh
   gh secret set NPM_TOKEN --repo voicetel/voiceml-rtc-sdk
   ```

Nothing else is needed for npm. The package's `repository` field already
names this repository, which provenance checks. **Provenance needs a public
repository**: npm refuses a provenance statement from a private one, so tag
the first release after the repository is made public.

### GitHub Packages and the GitHub Release

Both use the run's own `GITHUB_TOKEN`, with the `packages: write` and
`contents: write` permissions the publish job declares: there is no secret to
add. The organization has to allow members to publish public packages
(**Organization settings → Packages → Package creation**: Public). The first
publish creates the package `@voicetel/voiceml-rtc` and links it to this
repository through the `repository` field; after that its visibility and
access are under the package's settings.

### Optional, afterwards: npm trusted publishing

With [trusted publishing](https://docs.npmjs.com/trusted-publishers), npm
accepts a publish from this workflow on the strength of the run's OpenID
Connect token, and no long-lived npm token exists to leak or expire. The
settings live on the package, so set it up after the first publish:

1. On npmjs.com, open the package `@voicetel.com/voiceml-rtc`, then
   **Settings → Trusted Publisher → GitHub Actions**, and enter the
   organization `voicetel`, the repository `voiceml-rtc-sdk`, the workflow
   file `publish.yml`, and no environment.
2. Delete the secret: `gh secret delete NPM_TOKEN --repo voicetel/voiceml-rtc-sdk`.
   Without it, the workflow publishes through trusted publishing on its own
   (it needs npm 11.5.1 or newer, which the Node 24 the job uses ships, and
   checks that it has it). The publish still carries provenance.
3. Once a release has gone out that way, on the package's **Settings →
   Publishing access**, choose to require two-factor authentication and
   disallow tokens, then revoke the old token on npmjs.com.

### The live-testing environment (for the live acceptance only)

The live workflows request the `live-testing` environment. To run them on a
release tag, which the optional live gate needs, the environment has to accept
deployments from the release tags as well as from `main`. Add a tag rule `v*`
to its deployment policy:

```sh
gh api -X POST repos/voicetel/voiceml-rtc-sdk/environments/live-testing/deployment-branch-policies \
  -f name='v*' -f type=tag
```

and check that the policy lists `main` (branch) and `v*` (tag) and nothing
else:

```sh
gh api repos/voicetel/voiceml-rtc-sdk/environments/live-testing/deployment-branch-policies
```

Until then the release acceptance that a tag push also starts
(`live-release.yml`) is refused when its job requests the environment. That
does not stop the publish unless the live gate is required.

## 1. Prepare the version

On a claim branch, open a pull request that:

- sets the release version in every place that carries it, which
  `tests/docs.test.ts` requires to agree: `package.json` and
  `package-lock.json` (both its `version` and `packages[""].version`;
  `npm version <version> --no-git-tag-version` sets the three), `src/version.ts`,
  and the version badge of `README.md`,
- renames the `[Unreleased]` entry of `CHANGELOG.md` to the version and date
  (its body becomes the release notes),
- changes nothing else.

Regular CI (lint, typecheck, unit tests with coverage, the script tests,
offline RTC differentials, package checks) has to pass on the branch and
again on the merge.

A version with a pre-release part (`1.2.0-rc.1`) is published under the npm
dist-tag `next`, not `latest`, and its GitHub Release is marked as a
pre-release.

## 2. Tag the merge commit

Merge the pull request and note the merge commit SHA. Tag that SHA and push
the tag:

```sh
git fetch origin
git tag -a v<version> <sha> -m v<version>
git push origin v<version>
```

A tag is never moved. If the release fails on it for a reason in the code,
the version is not released: fix the failure on `main` and release the next
version.

## 3. Watch the publish

```sh
gh run list --workflow publish.yml --limit 1
gh run watch <run-id>
```

The run summary names the npm version and dist-tag, the GitHub Packages
version, the release and the commit. Then check what went out:

```sh
npm view @voicetel.com/voiceml-rtc@<version> version dist.tarball
npm audit signatures            # in a project that installed it: the provenance
gh release view v<version> --repo voicetel/voiceml-rtc-sdk
```

If a step failed for a reason outside the code (a missing or expired
`NPM_TOKEN`, a registry outage), fix that and rerun the failed job:
`gh run rerun <run-id> --failed`. What is already published is skipped.

## Requiring the live acceptance

`scripts/release-guard.mjs --require-live` (or `RELEASE_REQUIRE_LIVE=1` in
its environment) adds to the gate: each of `live-release.yml`,
`live-safari.yml`, `live-push.yml` and `live-pstn.yml` (in `call` mode, which
its run title names) must have a successful run whose `headSha` is the tagged
commit. It reads the runs with the GitHub CLI, so `gh` has to be signed in
with read access to the repository's Actions; anything it cannot read is a
refusal.

The Publish workflow requires it when it is dispatched with `require_live`,
or for every release when the repository variable `RELEASE_REQUIRE_LIVE` is
`true` (`gh variable set RELEASE_REQUIRE_LIVE --body true`). With the
variable set, the run a tag push starts stops at the gate, before anything is
published, until the live runs have passed on the tag. The order is then:

1. Push the tag. It starts **Live release acceptance** (`live-release.yml`),
   which refuses any ref but the tag `v<version>` of the `package.json` it
   checks out and runs, as jobs of one run, the strict live call gate in the
   `release` set (every live call check except the device-only modes, with
   the live  differential, which fails the run when the
   `TWILIO_CREDS_FILE` secret is missing; [rtc-parity.md](rtc-parity.md)
   explains the modes) and then the platform test matrix on the web driver.
2. Dispatch the other lanes **on the tag**. `--ref` takes a branch or a tag,
   never a bare SHA, and a dispatch on `main` tests whatever `main` is when
   the run starts:

   ```sh
   gh workflow run live-safari.yml --ref v<version>             # Safari, on a hosted macOS runner
   gh workflow run live-push.yml --ref v<version>               # push wake, Android emulator on a hosted Linux runner
   gh workflow run live-pstn.yml --ref v<version> -f mode=call  # one call to the telephone network
   ```

3. When all four have passed, publish:

   ```sh
   gh workflow run publish.yml --ref v<version> -f require_live=true
   ```

Hold further merges to `main` until the release is published: all live
workflows share the `live-tenant` concurrency group, and GitHub keeps at most
one pending run per group, so a newer pending run (a merge to `main` that
starts the platform matrix, or the nightly live call check at 05:30 UTC)
cancels an older pending one.

### Checking a run

For each run, check that it ran on the tagged commit and succeeded:

```sh
gh run view <run-id> --json headSha,headBranch,event,conclusion
git rev-parse v<version>^{commit}
```

`headSha` has to equal the tag's commit and `conclusion` has to be
`success`. **A cancelled run is never evidence**, nor is a failed or
unfinished one. A release run that shows `cancelled` was displaced, not
failed; rerun it (`gh run rerun <run-id>`), which keeps its commit.

## Publishing by hand

The workflow is the way to publish: a publish from a workstation carries no
provenance and goes to npm alone. If it is ever needed, do it from a clean
checkout of the tag:

```sh
git checkout v<version>
npm ci
npm publish --access public
```

`prepublishOnly` runs the same gate (`npm run release:check`; add
`-- --require-live` to `release:check` to check the live runs as well), then
the local gate (`release:local`): lint, typecheck, unit tests, the script
tests (`test:scripts`: the runtime-support gate, the live-check, sweep and
orchestrator tests and the offline RTC differentials), the build, and the
export checks. A publish of a commit that fails either gate is refused.

## 4. Record the evidence

Post on the release task: the tag and its commit SHA, the Publish run ID and
its summary, the npm and GitHub Packages versions, the release URL, and,
when the live gate was required, the run ID of `live-release.yml` and of each
lane with its `headSha`. Only then is the release complete.
