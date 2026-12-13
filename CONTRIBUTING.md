# Contributing to VoiceML RTC SDK

Thank you for helping improve the VoiceML RTC SDK. This guide applies to every contributor and to authorized sessions using coordinated development tooling.

## Requesting access

Repository coordination access is **by request only**. Contact the project owner or administrator through an existing VoiceTel channel to request it.

Access provides task tracking, workspace claims, and coordination with other contributors and agent sessions. It does not grant permission to deploy, publish a package, or change production infrastructure.

- Do not publish coordination endpoints, connection details, credentials, or tokens in the repository, issues, or pull requests.
- Access is required before editing files through agent tooling. The workspace claim protocol depends on it.
- Work only on the branch and in the worktree assigned to your claim, and keep the claim active while work is underway.
- Do not take over another session's claimed task or paths. Choose unclaimed work or coordinate a handoff with the owner.

## Community conduct

Be respectful, constructive, and inclusive in issues, pull requests, reviews, and coordination channels. Assume good faith, give actionable feedback, and keep discussion focused on the work.

Harassment, personal attacks, discriminatory behaviour, bad-faith contributions, and spam are not acceptable. Report conduct concerns privately to the project owner or administrator. Maintainers may warn a contributor, restrict access, or ban a contributor when needed to protect the community.

## Development setup

Use Node.js 20.19 or later and npm. Install the exact locked dependencies:

```sh
npm ci
```

The SDK is browser-focused TypeScript over `sip.js` 0.21.2 and WebRTC. Keep runtime dependencies minimal; `sip.js` is a peer dependency. Follow the naming, formatting, module layout, and dependency-injection patterns already present in `src/`.

## Code quality

TypeScript strict mode is required. Before submitting a pull request, run the complete local quality gate from the repository root:

```sh
npm run lint
npm run typecheck
npm test
npm run build
npx vitest run tests/package.test.ts
npm pack --dry-run
```

All existing tests must pass. Add meaningful tests for new behaviour, including success, edge, error, and recovery cases as applicable. Never weaken or delete a test merely to obtain a green result.

- Keep public types accurate and update affected documentation with every public API change.
- Keep commits focused and atomic, with clear messages that say what changed.
- Do not leave placeholders in production paths. Describe any unfinished integration precisely rather than claiming it works.
- Keep generated output, dependencies, and local tooling configuration out of commits unless the repository deliberately tracks them.

## Tests and live verification

Unit and transport tests must not use a network. Use the fake registrar, in-memory WebSocket, and fake media handlers in `tests/helpers/`. Browser, development-domain, PSTN, webhook, rtpengine, and device/emulator checks are separate integration checks.

A local proxy is not the deployed VoiceML platform. Record live checks and their evidence on the owning task, and do not mark a release complete while its live acceptance criteria remain unrun or unverified.

## Commits and pull requests: no fingerprints

Every pull request must comply with the project's No-Fingerprint Directive.

- Do not add AI agent attribution to commits, tags, pull request titles or bodies, release notes, source comments, or documentation. This includes `Co-authored-by` trailers naming agents, "Generated with" footers, and vendor or model names presented as authors or co-authors.
- Do not track agent artifacts: tool configuration or instruction files, prompt or session histories, MCP configuration, caches, memory directories, or similar files. Examples include `.claude/`, `CLAUDE.md`, and `.opencode/`; unlisted and future tool artifacts are covered by the same rule.
- Do not add agent paths to the committed `.gitignore`. Use the machine-wide Git excludes file or `.git/info/exclude` for local-only files.
- Do not force-add an excluded file. Stage intended files explicitly and review `git diff --cached --name-only` before every commit.
- Do not add attribution or sign-off trailers on behalf of a tool, and do not GPG-sign commits unless the owner explicitly requests it.

The verification script stays **outside** the repository. Before every commit, check the staged paths:

```sh
~/.local/bin/nofp-check.sh --staged
```

Before every push, refresh remote-tracking refs and run the full check:

```sh
git fetch --prune origin
~/.local/bin/nofp-check.sh
```

Both commands must print `OK`. If a tool injects attribution, bypass only the specific hook that injected it. If it creates local tool files, leave them untracked and exclude them outside the repository. Never commit the verification script, an agent helper, or an injected artifact.

## Pull request review

Keep the branch current with `main` by merging rather than rebasing published work. Resolve conflicts without discarding another contributor's changes, then rerun the complete quality gate on the merged result.

A pull request should explain:

1. What changed and why.
2. Which checks ran and their results.
3. Any behaviour that was not verified, especially live-platform acceptance.

Merge only when the branch merges cleanly and required checks pass. Release tags and npm publication have additional acceptance gates; a green pull request alone is not a release claim.

## Reporting issues and security concerns

Use the repository's issue tracker for reproducible bugs and feature requests. Include the relevant SDK version, browser or app runtime, state transitions, and redacted logs. Never include access tokens, SIP digest responses, push tokens, customer recordings, or production credentials.

Report security and conduct concerns privately to the project owner or administrator rather than posting sensitive details publicly.
