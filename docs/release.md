# Releasing

A release is a version tag on a commit of `main`. Pushing the tag starts the
**Publish** workflow (`.github/workflows/publish.yml`), which runs the whole
of CI on the tagged commit and then, from a clean checkout of that commit:

1. checks that the commit is on `main`, that the tag, `package.json`, `package-lock.json` and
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
repository**: npm refuses a provenance statement from a private one.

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

## 1. Prepare the version

On a claim branch, open a pull request that:

- sets the release version in `package.json` and `package-lock.json` (both
  its `version` and `packages[""].version`;
  `npm version <version> --no-git-tag-version` sets the three), and in `src/version.ts`,
- renames the `[Unreleased]` entry of `CHANGELOG.md` to the version and date
  (its body becomes the release notes),
- changes nothing else.

Leave the version badge and the CDN URLs in the README, docs and examples as
they are: the new version is not on npm yet, so they would lead to a `404`.
They move in step 4. CI refuses a version there that npm does not have.

Regular CI (lint, typecheck, unit tests with coverage, the script tests,
and package checks) has to pass on the branch and
again on the merge.

A version with a pre-release part (`1.2.0-rc.1`) is published under the npm
dist-tag `next`, not `latest`, and its GitHub Release is marked as a
pre-release. A version older than npm's `latest` (`0.7.5` after `0.8.0`) goes
out under the tag of its line, `release-0.7`, so that `latest` never moves
back. If npm does not say what `latest` is, the run stops before it publishes
anything (`scripts/dist-tag.mjs`).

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

## 4. Move the pinned version

Once the new version is npm's `latest` (a pre-release is not), open a second
pull request that sets it in the version badge and the CDN URL of `README.md`,
both CDN URLs of `docs/browser-bundle.md`, and `README.md` and `index.html` in
`examples/cdn-script-tag`. Then:

```sh
npm run release:pins
```

It asks npm, and names every pin that is not published or that differs from
the others. CI runs it too. The README inside the npm package therefore names
the release before it.

## 5. Record the evidence

Record the tag and its commit SHA, the Publish run ID and its summary, and
the npm and GitHub Packages versions. Only then is the release complete.

## Publishing by hand

The workflow is the way to publish: a publish from a workstation carries no
provenance and goes to npm alone. If it is ever needed, do it from a clean
checkout of the tag:

```sh
git checkout v<version>
npm ci
npm publish --access public
```

`prepublishOnly` runs the same gate (`npm run release:check`), then
the local gate (`release:local`): lint, typecheck, unit tests, the script
tests, the build, and the
export checks. A publish of a commit that fails either gate is refused.
