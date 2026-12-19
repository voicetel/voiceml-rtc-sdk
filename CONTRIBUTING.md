# Contributing to the VoiceML RTC SDK

Thank you for helping improve the VoiceML RTC SDK. Bug reports, fixes, tests and documentation are all welcome.

## Community conduct

Be respectful, constructive and inclusive in issues, pull requests and reviews. Assume good faith, give actionable feedback, and keep discussion focused on the work.

Harassment, personal attacks, discriminatory behaviour, bad-faith contributions and spam are not acceptable. Report conduct concerns privately to the maintainers at support@voicetel.com. Maintainers may warn, restrict or ban a contributor when needed to protect the community.

## Before you start

- For a bug, open an issue with the SDK version, the browser or app runtime and its version, what you did, what you expected, and what happened. Redacted logs at `logLevel: 'debug'` help (see [Reporting issues](#reporting-issues)).
- For a new feature or a change of behaviour, open an issue first to agree on the approach. The SDK mirrors 's Voice SDK: a change that departs from it needs a reason, and an entry in [docs/-differences.md](docs/-differences.md).
- Security problems are not reported in issues: see [SECURITY.md](SECURITY.md).

## Workflow: fork and pull request

1. Fork `voicetel/voiceml-rtc-sdk` and clone your fork.
2. Create a branch from `main` for one change.
3. Make the change with its tests and documentation.
4. Run the checks below until they pass.
5. Push the branch to your fork and open a pull request against `main`.

Keep your branch current with `main` by merging it in rather than rebasing a branch others have seen. Resolve conflicts without discarding anyone else's changes, and run the checks again on the result.

## Development setup

Use Node.js 20.19 or later and npm. Install the exact locked dependencies:

```sh
npm ci
```

The SDK is browser-focused TypeScript over `sip.js` 0.21.2 and WebRTC. Keep runtime dependencies minimal; `sip.js` is a peer dependency. Follow the naming, formatting, module layout and dependency-injection patterns already in `src/`.

## Checks

TypeScript strict mode is required. Before opening a pull request, run the whole local gate from the repository root:

```sh
npm run lint
npm run typecheck
npm test
npm run test:scripts
npm run build
npm run check:exports
```

`npm test` runs without a build; once `dist/` exists, `tests/package.test.ts` also checks the packed package. CI runs the same checks on Node 20.19, 22 and 24, the Capacitor smoke harness under `scripts/capacitor-smoke`, an offline parity comparison in Chromium (`npm run test:rtc`; install the browser first with `npx playwright-core install chromium`), a dependency audit, a secret scan and static analysis. A pull request is merged only when they pass.

- Keep cyclomatic complexity at **10 or less per function**. `npm run lint` enforces it for `src/`; check changed scripts and tests with `npx eslint <files> --rule 'complexity: [error, 10]'`.
- Don't add duplicated blocks or unused exports. Remove dead code, but keep documented package exports.
- Keep public types accurate, and update the README and `docs/` with every change to the public API.
- Add an entry under the next version in [CHANGELOG.md](CHANGELOG.md) for anything an application can notice.

### Dependencies and secrets

- Commit `package-lock.json` with any dependency change. CI installs with `npm ci`, so a manifest that drifts from the lockfile fails.
- `npm audit` runs on every pull request; high and critical findings block the merge.
- Every commit is scanned for secrets. Use synthetic fixtures, never real credentials, tokens, phone numbers or recordings. Invented host names use `example.invalid` or another reserved name.
- Keep generated output, `node_modules`, and local editor or tooling configuration out of commits.

## Tests

Unit and transport tests never use the network. Use the fake registrar, in-memory WebSocket and fake media handlers in `tests/helpers/`. The live checks against a deployed platform, , the telephone network or devices are separate workflows that maintainers run; a pull request does not need them.

- Coverage stays at or above **90% lines and 85% branches** (`npm run test:coverage`).
- All tests pass. Do not merge flaky tests or use `skip` to hide a failure.
- Every bug fix comes with a regression test that fails before the fix.
- Exercise the transitions of [the state machines](docs/state-machines.md) a change touches, including expired tokens, a lost socket mid-call and a `401` on re-registration.
- New SIP behaviour is tested against the fake registrar: requests, retries and their timing.

## Commits and pull requests

- Keep commits focused, with messages that say what changed and why.
- A pull request explains what changed and why, which checks ran, and anything that was not verified (for example behaviour that only a live platform or a real device shows).
- By contributing, you agree that your contribution is licensed under the repository's [LICENSE](LICENSE).

## Reporting issues

Use the [issue tracker](https://github.com/voicetel/voiceml-rtc-sdk/issues) for reproducible bugs and feature requests. Include the SDK version, the browser or app runtime, the state transitions you saw, and redacted logs. Never include access tokens, SIP digest responses, push tokens, customer recordings or production credentials. The SDK's own log redacts them, but check what you paste.
