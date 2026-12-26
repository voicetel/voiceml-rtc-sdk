# State machines

`Device` and `Call` hold their state rules independently of any network transport.
Each table below specifies the legal transitions, the events emitted, and the
behaviour of every method in every state. Every row is covered by unit tests
against a network-free transport (`tests/device.test.ts`, `tests/call.test.ts`),
and every row a wire can carry is driven the same way through the real SIP
transport against the fake registrar (`tests/sip-state-machine.test.ts`).

Beyond the row-by-row cases, the machines are tested as models
(`tests/model/`). An executable encoding of these tables is driven with
seeded, randomized action sequences against the SDK — through the
network-free transport (`device-model.test.ts`) and through the fake
registrar (`sip-model.test.ts`) — and every observable must match the model
at every step: the device and call states, the exact event streams, the
promise outcomes and thrown errors, and the transport's side effects. The
runs are deterministic (seeded), entirely offline, and part of the ordinary
test suite, so an interleaving the hand-written cases never reach is covered
on every CI run.

## Events and exceptions

`Device`, `Call` and `device.audio` raise events as Node's `EventEmitter` does
(`tests/emitter-parity.test.ts` checks it):

- An exception in a listener stops the listeners after it. When a method of
  yours raised the event, the exception comes out of that method: `mute()`,
  `disconnect()`, `destroy()`. `register()` rejects with one from a
  `registering` listener. When the network raised the event, nobody is there to
  catch it, and it is an uncaught exception (the console and `window.onerror`).
- An `error` of a `Device` or of `device.audio` that nobody listens for is
  thrown, and so is an uncaught exception. **Listen for `error` on every
  device.** A `Call`'s built-in hooks are private, not entries in its public
  listener registry: a non-fatal `Call` error nobody listens for is dropped,
  and `removeAllListeners()` does not break the ringtone, mute sync, token
  relay or error handling.

The transitions below complete in either case: a call is released and a device
is destroyed whatever a listener throws (`tests/listener-isolation.test.ts`).

A `PreflightTest` (from `Device.runPreflight(token, options)`) raises its events the same
way: a listener that throws stops the listeners after
it. When `stop()` ends the test, what a `failed` listener throws comes out of
`stop()`. When the network, the registration, the test call or a timer ends
it, nobody is there to catch it, and
it is an uncaught exception. The test settles its own state before it raises
an event, so a listener that throws does not keep it from ending: by
`completed` or `failed` its `status` is set and its timers are cleared. With
`fakeMicInput`, the twenty-second timer that ends the test is armed as soon as
the test call is placed, so a call that is never answered still completes;
without it, a ringing test call ends only with `stop()` or the far end. While
the call is being placed, the signalling deadline still bounds it.
The verdict may be raised while the device is going offline, from inside its
`destroy()`; the device is still destroyed and the fake microphone still
released whatever a listener throws (`tests/preflight.test.ts`). A
`PreflightTest` has no `error` event.

### Where an error is raised

| What failed | Raised on | Order |
| --- | --- | --- |
| Registration, the signalling connection, the token | `Device` | — |
| A token that was refused for a call | `Device` with the call, then the `Call` | `error`, then `disconnect` |
| A call that the far side ended with an error | `Call` | `error`, then `disconnect` |
| The media of a call: `accept()` failed, or the connection was lost for good (`31003`, `53405`) | `Call` | `disconnect`, then `error` |
| A digit or message that was not sent, or audio the browser would not play | `Call` | `error` alone, the call goes on |

By the time `disconnect` is raised the device has let go of the call:
`device.calls` does not have it and `isBusy` is false
(`tests/call.test.ts`, `tests/sip-state-machine.test.ts`).

## Device

States (`Device.State` / `DeviceState`): `unregistered`, `registering`, `registered`, `destroyed`.

A newly constructed `Device` starts in `unregistered` and opens no signalling channel until `register()` or `connect()` is called.

| Current state | Action / trigger | Next state | Events emitted | Return / error |
| --- | --- | --- | --- | --- |
| `unregistered` | `register()` succeeds | `registering` → `registered` | `registering`, then `registered` | resolves |
| `unregistered` | `register()` fails | `registering` → `unregistered` | `registering`, then `unregistered`, then `error(err)` | rejects |
| `unregistered` | `register()` while the connection cannot be opened | `registering` | `registering`, then `error(31000)` and `error(31005)` for each attempt the network fails, and none for one the SDK gives up itself after 5 s, of a socket that never speaks | waits: resolves or rejects as above once a connection is open, with the backoff of a reconnection in between. `destroy()` and the back/forward cache end it |
| `registering` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `registered` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `destroyed` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `registering` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `registered` | `unregister()` succeeds | `unregistered` | `unregistered` | resolves |
| `registered` | `unregister()` fails | unchanged | `error(err)` | rejects |
| `registered` | `destroy()` while `unregister()` is unanswered | `unregistered` → `destroyed` | as `destroy()` | `unregister()` resolves: the registration is given up either way, and the answer is not waited for |
| `destroyed` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `connect(opts?)` early setup succeeds (idle) | unchanged | none before return | resolves `Call` (`OUTGOING`, `connecting`) after initial input, connection and INVITE setup |
| `unregistered` / `registering` / `registered` | `connect(opts?)` early input / INVITE setup fails | unchanged | none on a Call; no Call is added to `calls` or returned | rejects the setup error; the outgoing slot is free for a retry |
| `unregistered` / `registering` / `registered` | `connect(opts?)` while the connection cannot be opened | unchanged | `error(31000)` and `error(31005)` for each attempt the network fails, and none for one the SDK gives up itself after 5 s, of a socket that never speaks | waits, and goes on once a connection is open. `destroy()` rejects it |
| `unregistered` / `registering` / `registered` | `connect(opts?)` (busy, or another `connect()` in early setup) | unchanged | none | rejects `InvalidStateError`; an early setup does not make `isBusy` true because no Call is public yet |
| `destroyed` | `connect(opts?)` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `updateToken(token)` | unchanged | none (counts `tokenWillExpire` anew) | returns; throws `InvalidArgumentError` on non-string. The token in use is only counted anew |
| `unregistered` / `registering` / `registered` | `updateToken(token)` that cannot be read | unchanged | `error(20101)`, after the method has returned | returns; the token, the identity and the expiry notice stay |
| `registered` | `updateToken(token)` for another identity | `unregistered` → `registering` → `registered` | `unregistered`, `registering`, then `registered` | once the calls in progress are over; `identity` changes with `registered` |
| `destroyed` | `updateToken(token)` | unchanged | none | throws `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `updateOptions(opts)` | unchanged | none | returns; `tokenRefreshMs` counts from the next connection or token |
| `destroyed` | `updateOptions(opts)` | unchanged | none | throws `InvalidStateError` |
| `unregistered` | `destroy()` | `destroyed` | `destroyed`, then all listeners removed | returns |
| `registering` / `registered` | `destroy()` | `unregistered` → `destroyed` | `unregistered`, `destroyed`, then all listeners removed | rejects pending calls, disconnects active calls |
| `destroyed` | `destroy()` | `destroyed` | none | no-op |
| non-`destroyed` | the page is left (`pagehide`) | as `destroy()` | as `destroy()` | also when the page may be cached (`persisted`) and there is a call: one in progress, one being placed, or one that rings |
| `registering` / `registered` | the page goes into the back/forward cache with no call | `unregistered` | `unregistered` | the connection is closed and stays closed; a `register()` under way rejects, without an `error` event |
| `registered` | the page goes into the back/forward cache with no call while `unregister()` is unanswered | `unregistered` | `unregistered` | `unregister()` resolves as the connection closes, and the device stays unregistered when the page is back. The registrar can keep the binding until it expires, when the request did not reach it |
| `unregistered` | the page goes into the back/forward cache with no call | unchanged | none | as above |
| `unregistered` | the page is back from the cache (`pageshow`), and was registered or was to be | as `register()` | as `register()` | one that fails is tried again, as after a connection that dropped |
| `registering` / `registered` | transport `unregistered` | `unregistered` | `unregistered` | after `error(31005)` when the connection broke, and without an `error` when it was closed in good order or fell silent |
| `unregistered` | the transport registers again by itself: the connection is back, or there is a new token | `registering` → `registered` | `registering`, then `registered` | `registering`, `unregistered`, `error(err)` when it is refused |
| non-`destroyed` | transport `error(20104)` | unchanged | `error(err)` (no `tokenWillExpire` until `updateToken`) | — |
| non-`destroyed` | `exp - tokenRefreshMs` reached | unchanged | `tokenWillExpire(device)` (next tick if already in window) | see [The expiry notice](#the-expiry-notice) |
| non-`destroyed` | transport `incoming` (idle, or `allowIncomingWhileBusy: true`) | unchanged | `incoming(call)` (`INCOMING`, `pending`) | — |
| non-`destroyed` | transport `incoming` (busy and `allowIncomingWhileBusy: false`) | unchanged | none | transport call ignored |
| `destroyed` | transport `incoming` | unchanged | none | transport call ignored |

### The expiry notice

`tokenWillExpire` is counted as in `@twilio/voice-sdk` 2.19.2, but that a new
token starts the count anew at once. There it does so with the next connection
alone, and `updateToken()` leaves the notice of the old token under way.

- From the first connection to the platform, which `register()` or `connect()`
  opens. A device that has done neither is not told.
- Anew from each later connection, and from each `updateToken()`. In the last
  seconds of a token the notice is therefore given again when the connection
  is restored, or when the same token is given once more, though not twice
  within a second.
- With the `tokenRefreshMs` there is at that time: `updateOptions()` changes
  the notice after the next connection or token, and not the one under way.
- Without regard to the registration: `unregister()` and a connection that is
  down do not stop it.

### Placing and answering

As in `@twilio/voice-sdk` 2.19.2 (`Device.connect`, `isBusy`, `beforeAccept`),
pending invitations can coexist and do not make the device busy. Placing a
call silently ignores pending invitations. Accepting an invitation makes the
device busy before media opens and disconnects any previous active call.
Busy devices ignore new invitations by default so other registrations can answer.

The promise boundary is deliberate: an invalid target, an unreadable token, an
initial microphone failure, and a failure to create/send the initial INVITE
reject `connect()` before a public `Call` exists. A connection that cannot be
opened does not: `connect()` waits for one, as `register()` does. Once the INVITE is
sent, ringing, refusal, answer and hangup remain Call events. If an in-process
registrar answers in the same microtask sequence, the SIP transport holds those
events until the caller has had its opportunity to attach listeners. Destroying
the device during setup releases a late transport result without exposing it.

## Call

States (`Call.State` / `CallStatus`): `pending`, `connecting`, `ringing`, `open`, `reconnecting`, `closed`.

- Incoming calls start in `pending` (`direction: "INCOMING"`).
- Outgoing calls start in `connecting` (`direction: "OUTGOING"`).
- A `closed` call is terminal: no further state changes or events are emitted, but for the `error` that follows the `disconnect` of a call whose media failed.

| Current state | Action / trigger | Next state | Events emitted | Notes |
| --- | --- | --- | --- | --- |
| `pending` | `accept()` | `connecting` | none (awaits media) | `accept(call)` emits once media opens |
| `pending` | `accept()` fails: the microphone was refused (`31401`) or not opened (`31402`), or the media failed otherwise | `closed` | `disconnect(call)`, `error(err)` | on the call alone; the device has already forgotten it |
| `pending` | `reject()` | `closed` | `reject` | notifies caller |
| `pending` | `ignore()` | `closed` | none | silent locally; caller keeps ringing |
| `pending` | `disconnect()` | unchanged (`pending`) | none | no-op; use `reject()` or `ignore()` |
| `pending` | remote cancel | `closed` | `cancel({ answeredElsewhere })` | `answeredElsewhere` is `true` when the CANCEL carries the reason `SIP;cause=200`, which the platform sends to the devices that did not answer a call another device of the identity took |
| `connecting` | remote ringing | `ringing` | `ringing(hasEarlyMedia)` | — |
| `ringing` | remote ringing | unchanged | `ringing(hasEarlyMedia)` | every notification is raised, including a later change in early media |
| `open` / `reconnecting` / `closed` | remote ringing | unchanged | none | ignored |
| `connecting` / `ringing` | media opens | `open` | `accept(call)` | emitted only on first open |
| `connecting` / `ringing` / `open` / `reconnecting` | `disconnect()` | `closed` | `disconnect(call)` | — |
| `connecting` / `ringing` / `open` / `reconnecting` | remote hangup | `closed` | optional `error(err)`, then `disconnect(call)` | — |
| `connecting` / `ringing` / `open` / `reconnecting` | media lost for good (`31003`, `53405`) | `closed` | `disconnect(call)`, `error(err)` | — |
| `open` | media lost (`reconnecting`) | `reconnecting` | `reconnecting(err)` | plain ICE disconnection without low-bytes evidence stays `open`; ignored outside `open` |
| `open` / `reconnecting` | signalling connection lost, or an attempt to reopen it failed (`reconnecting`, 53001) | `reconnecting` | `reconnecting(err)` | after the device's `error`, when there is one; healthy media goes on; a call that is not answered yet is left as it is |
| `reconnecting` | media lost as well (`reconnecting`, 53405) | `reconnecting` | `reconnecting(err)` | — |
| `reconnecting` | signalling and media both back (`reconnected`) | `open` | `reconnected` | the status is `open` once the listeners have run, and `accept` is not re-emitted. With the media still lost, the status stays `reconnecting` |
| `open` | the far side transfers the call (`REFER`, accepted) | `reconnecting` | `reconnecting(err)` (53000) | `parameters.From` names the target; see [Following a far-end transfer](multi-call.md#following-a-far-end-transfer) |
| `reconnecting` | the transfer target answers | `open` | `reconnected` | `parameters.CallSid` follows when the target's call has one; `accept` is not re-emitted |
| `reconnecting` | the transfer target refuses, does not respond, or cannot be used, and the previous dialog is still there | `open` | `error(err)`, then `reconnected` | the previous `parameters` are restored. Without the previous dialog the call is `closed`: `error(err)`, then `disconnect(call)` |
| non-`closed` | `mute(shouldMute = true)` | unchanged | `mute(isMuted, call)` only if state changed | no-op when `closed` |
| any | `sendDigits(digits)` | unchanged | `error(err)` if transport send fails | returns `void`; throws `InvalidArgumentError` on chars outside `0-9*#w`; no-op when `closed` |
| non-`closed` (with `CallSid`) | `sendMessage(msg)` | unchanged | `messageSent(msgWithSid)` after signalling acceptance, or `error(err)` | returns its generated `voiceEventSid` immediately; throws `InvalidArgumentError` on bad fields, `InvalidStateError` when `closed` or missing `CallSid` |
| `closed` | `accept()` / `ignore()` / `disconnect()` / `mute()` | `closed` | none | no-op |
| `closed` | `reject({ statusCode? })` | `closed` | none | no-op for omitted or valid `statusCode`; an unsupported `statusCode` still throws `InvalidArgumentError`, because it is validated before the state check |
| `closed` | any transport event or completion of a send started earlier | `closed` | none | ignored |

`sendDigits()` and `sendMessage()` keep their transport work asynchronous internally but return no promise. Transport failures raise `error`; an unawaited send therefore causes no unhandled rejection. Closing a call before its send completes suppresses that send's late `messageSent` or `error`.
