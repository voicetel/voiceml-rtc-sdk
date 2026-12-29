# Live testing

The unit tests run the SDK against a simulated platform. The live suite runs
it against the real one: headless Chromium phones, with a simulated
microphone, call each other on the **VoiceML test account**. It answers the
questions only a real call can, such as whether a call survives hold on the
platform's media server.

It uses test-only identities (`live_a_…`, `live_b_…`) on the test account.
It dials no telephone number and touches no customer account. It never runs
in CI: it needs the test account's credentials and makes real calls.

Run the browser call harness first (`npm run test:call`, in `tests/call/`).
It needs no account: the built bundle runs in a real Chromium against a mock
SIP edge on loopback, and it runs in CI. A pass there shows that the SDK
behaves as the platform's edge expects on the wire, and nothing about the
platform itself. This suite is the step after it.

## Scenarios

| Scenario | What it proves |
|---|---|
| `call` | A call between two clients connects with audio both ways, and the callee can end it. |
| `hold` | Hold and resume keep the call, first on the caller's side and then on the callee's, and the audio comes back each time (#355). |
| `forked-ring` | Two registrations of one identity both ring; when one answers, the other stops ringing (#355). |
| `decline` | Declining an incoming call ends the caller's attempt. |
| `caller-cancels` | The caller hangs up while it rings, and the callee stops ringing. |

A failure prints the events each phone saw, in order, so it says what
happened and not only what did not.

## One-time setup

Set the test account's SID, its auth token, and the REST host of a platform
node:

```sh
export VOICEML_ACCOUNT_SID=AC…
export VOICEML_AUTH_TOKEN=…
export VOICEML_API_BASE=https://east-1.us.voiceml.voicetel.com
npm run live:setup
```

`live:setup` can be run again at any time. It changes only what differs:

1. It publishes the test call flow on voiceml.org: a `<Dial>` to the client
   named in the caller's `To`. Live calls therefore cross the platform's media
   server exactly as real calls do.
2. It points the account's `voiceml-rtc-live` Voice Application at that call
   flow, creating the application the first time.
3. It creates the `voiceml-rtc-live` API signing key the first time.
4. It reads the account's `*.vml.voice.tel` SIP domain. `VOICEML_SIP_DOMAIN`
   overrides it.

It saves everything to `~/.config/voiceml-rtc-live.env` with mode 0600, or to
the path in `VOICEML_LIVE_ENV`. That file holds the key's secret: keep it out
of every repository. A value in the environment takes precedence over the
file.

## Running

```sh
npm run build                          # the suite runs the built browser bundle
npm run test:live                      # every scenario
npm run test:live -- hold forked-ring  # some of them
```

Each scenario prints `PASS` or `FAIL` with its duration. The exit status is 0
only when all of them pass. Opening a phone and placing a call are each bounded
to 15 seconds, and the whole run to 180 seconds by default
(`VOICEML_LIVE_SUITE_TIMEOUT_MS` overrides it), so an unreachable edge ends in a
`FAIL` line instead of hanging. `SIGINT` or `SIGTERM` stops the run and closes
the browser and local server. The phones need outbound UDP to the platform's
media addresses, as any browser phone does (see [SIP transport](sip-transport.md), ICE).

## Adding a scenario

Add a function to `scenarios` in `scripts/live/run.mjs`. It receives
`open(label, identity)`, which starts and registers a phone, and `run`, a
short random tag to keep identities apart between runs. The phone's methods
are in `scripts/live/phone.html` (`window.lab`). Test the scenario's logic
offline in `scripts/live/live.test.mjs` where you can.

## Calls without the platform

A third suite runs the built bundle in a real Chromium against a mock SIP edge
on loopback: no account, no credentials and no network. Every change can run
it, and CI runs it in a container with `--network none`. It proves the SDK's
signalling and media setup on the wire, not what the platform does with them:
media goes from browser to browser, where in production it goes through the
platform's media server. The live suite stays the gate for the platform.

```sh
npm run build
npm run test:call          # on this machine
npm run test:call-docker   # in a container with no network
```

See [tests/call/README.md](../tests/call/README.md) for its scenarios, what a
pass shows and what it does not.
