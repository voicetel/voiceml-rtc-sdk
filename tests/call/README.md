# Browser calls against a mock edge

The unit tests run the SDK against a simulated platform in Node. The live
suite runs it against the real platform, on the VoiceML test account. This
harness sits between them: it runs the **built browser bundle in a real
Chromium**, and has the phones call each other through a mock SIP edge on
loopback. It needs no account, no credentials and no network.

```sh
npm run build              # the harness runs dist/browser/voiceml-rtc.min.js
npm run test:call          # every scenario, on this machine
npm run test:call -- hold transfer   # some of them
npm run test:call-docker   # the same in a container with no network
```

Each scenario prints `PASS` or `FAIL` with its duration. The exit status is 0
only when all of them pass. A failure prints the events each phone saw, in
order. Set `VOICEML_MOCK_TRACE=1` to print every SIP message the edge handles.

## What a pass shows, and what it does not

It shows that the SDK does what the platform's edge expects of it, on the wire:
it registers through a Digest challenge, rings, answers, holds, cancels,
declines, follows a transfer, sends digits and texts, mutes, refuses a second
caller, and takes a hangup from the platform.

It does not show what the platform does with any of that. The edge here is a
relay: the offer and the answer pass through it unchanged, so **media goes from
browser to browser**, where in production it goes through the platform's media
server. Nothing here reaches the platform's routing, call flows, recording or
SIP interoperability. A green run is a necessary gate before the live suite,
not a substitute for it: see [Live testing](../docs/live-testing.md).

## Scenarios

| Scenario | What it proves |
|---|---|
| `register` | Each phone answers one Digest challenge and registers once. |
| `call` | A call connects with audio both ways; the caller, the callee and the edge agree on its CallSid, and the callee sees who called. |
| `hold` | Hold and resume keep the call, on either side. |
| `forked-ring` | Two registrations of one identity both ring; when one answers, the other stops. |
| `decline` | Declining an incoming call ends the caller's attempt with the callee's refusal. |
| `caller-cancels` | The caller hangs up while it rings, and the callee stops ringing. |
| `digits` | Digits each side sends reach the edge as SIP INFO, in order. |
| `message` | A text the caller sends reaches the callee, and one from the application reaches the caller. |
| `mute` | Muting silences the sender without ending the call. |
| `busy` | A second call to a phone already in a call is refused, and the first call goes on. |
| `transfer` | The platform refers the callee to a third phone: it follows, the new INVITE names who referred it, and the caller is let go. |
| `platform-hangup` | The platform ends the call from its side, and both phones see it. |

## How it works

- `run.mjs` starts the edge and serves `phone.html` and the bundle on loopback
  HTTP, launches headless Chromium with a simulated microphone, and gives each
  phone its own browser context.
- `phone.html` is the driver: `window.lab` wraps one `Device` and records every
  event it and its call raise.
- `edge.mjs` is the mock SIP edge: SIP over a secure WebSocket with a
  certificate made for the run, Digest challenges whose password is the access
  token, and the relay between the two browsers. It keeps every message of
  every call, so a scenario can check the wire and not only the phones.

Two things the edge does deserve to be known before a scenario is added:

- **It relays every response as it was sent, and never rewrites a dialog
  tag.** The callee's SDK answers the INVITE with its own `100 Trying` and
  `180 Ringing`, and the caller's `ringing` event comes from that `180`. The
  edge passes both to the caller unchanged, so the two ends share one dialog
  and the caller's ACK carries the callee's tag, which is what confirms the
  callee's answer. A `180 Ringing` of the edge's own, under the edge's tag,
  left the callee unconfirmed: it retransmitted its `200 OK` and never sent
  a BYE.
- **A request the edge sends on a leg takes a CSeq number.** It is written as
  the other party would have sent it, with that party's next number. A sip.js
  peer refuses a request whose number is not higher than the last it saw, so a
  scenario does not let the same party send again on that dialog afterwards:
  `message` has the caller hang up, because the edge spoke on the caller's leg
  as the callee.
- **A busy phone refuses the second call itself.** By default a device that is
  in a call ignores a second INVITE and sends no final response, so that
  another registration of the same identity can answer. The page creates its
  `Device` with `allowIncomingWhileBusy`, as the dashboard phone does, and
  `busy` has it answer `486`.

Digits are invisible to the edge when they travel in the audio (RFC 4733
inside SRTP). The `digits` scenario sets `edge.infoDigits` before the call, and
the edge then removes `telephone-event` from the offer, so both SDKs fall back
to SIP INFO, which the edge records.

## Nothing leaves the machine

The harness reaches nothing beyond loopback, by construction and not only by
intent:

- The SIP domain is `mock.invalid`, a reserved name that never resolves. The
  SDK has no default server for a domain outside the platform's zone, so a
  missing `sip.server` throws when the `Device` is made. With a name under
  `vml.voice.tel` it would instead fall back to the platform's own edge.
- Chromium runs with `--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`:
  no host name resolves, `localhost` included; only the one loopback literal the
  harness uses connects. Host candidates are plain addresses, so media needs no
  mDNS.
- Each phone watches its page: a WebSocket to anything but the edge, or a
  request to anything but loopback, fails the scenario with the address.

## The container

`Dockerfile` builds the bundle from the checkout and runs the harness with
`--network none`: only loopback exists, so a pass proves that nothing in the
harness reaches outside. Chromium leaves the loopback interface out of ICE by
default, so the harness passes `--allow-loopback-in-peer-connection`; without
it, gathering completes with no candidate and every answered call fails with
`53405` the moment the callee accepts. The image is the one Playwright pins for
this version of `playwright-core`; move them together.

Chromium is the only browser in the container. Firefox runs the SDK's meeting
browser test; it does not run this harness.

## Adding a scenario

Add a function to `scenarios` in `run.mjs`. It receives `open(label, identity)`,
which starts and registers a phone, `run`, a short random tag that keeps
identities apart, and `edge`, the mock edge (`lastCall()` for the call just
placed). The phone's methods are in `phone.html` (`window.lab`). Check the wire
as well as the phones where the scenario is about what the SDK sent.
