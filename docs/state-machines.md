# State machines

`Device` and `Call` hold their state rules independently of any network transport.
Each table below specifies the legal transitions, the events emitted, and the
behaviour of every method in every state. Every row is covered by unit tests
against a network-free transport (`tests/device.test.ts`, `tests/call.test.ts`),
and every row a wire can carry is driven the same way through the real SIP
transport against the fake registrar (`tests/sip-state-machine.test.ts`).

An event listener that throws changes none of this. The other listeners run, the
transition completes, and the exception is reported as an uncaught one (the
console and `window.onerror`), not to the method or transport that raised the
event (`tests/listener-isolation.test.ts`).

## Device

States (`Device.State` / `DeviceState`): `unregistered`, `registering`, `registered`, `destroyed`.

A newly constructed `Device` starts in `unregistered` and opens no signalling channel until `register()` or `connect()` is called.

| Current state | Action / trigger | Next state | Events emitted | Return / error |
| --- | --- | --- | --- | --- |
| `unregistered` | `register()` succeeds | `registering` → `registered` | `registering`, then `registered` | resolves |
| `unregistered` | `register()` fails | `registering` → `unregistered` | `registering`, then `unregistered`, then `error(err)` | rejects |
| `registering` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `registered` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `destroyed` | `register()` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `registering` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `registered` | `unregister()` succeeds | `unregistered` | `unregistered` | resolves |
| `registered` | `unregister()` fails | unchanged | `error(err)` | rejects |
| `destroyed` | `unregister()` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `connect(opts?)` early setup succeeds (idle) | unchanged | none before return | resolves `Call` (`OUTGOING`, `connecting`) after initial input, connection and INVITE setup |
| `unregistered` / `registering` / `registered` | `connect(opts?)` early input / connection / INVITE setup fails | unchanged | none on a Call; no Call is added to `calls` or returned | rejects the setup error; the outgoing slot is free for a retry |
| `unregistered` / `registering` / `registered` | `connect(opts?)` (busy, or another `connect()` in early setup) | unchanged | none | rejects `InvalidStateError`; an early setup does not make `isBusy` true because no Call is public yet |
| `destroyed` | `connect(opts?)` | unchanged | none | rejects `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `updateToken(token)` | unchanged | none (reschedules `tokenWillExpire`) | returns; throws `InvalidArgumentError` on non-string. Nothing at all for the token in use |
| `unregistered` / `registering` / `registered` | `updateToken(token)` that cannot be read | unchanged | `error(31204)` | returns; the token, the identity and the expiry notice stay |
| `registered` | `updateToken(token)` for another identity | `unregistered` → `registered` | `unregistered`, then `registered` | once the calls in progress are over; `identity` changes with `registered` |
| `destroyed` | `updateToken(token)` | unchanged | none | throws `InvalidStateError` |
| `unregistered` / `registering` / `registered` | `updateOptions(opts)` | unchanged | none (reschedules a pending notice if `tokenRefreshMs` changes) | returns |
| `destroyed` | `updateOptions(opts)` | unchanged | none | throws `InvalidStateError` |
| `unregistered` | `destroy()` | `destroyed` | `destroyed`, then all listeners removed | returns |
| `registering` / `registered` | `destroy()` | `unregistered` → `destroyed` | `unregistered`, `destroyed`, then all listeners removed | rejects pending calls, disconnects active calls |
| `destroyed` | `destroy()` | `destroyed` | none | no-op |
| non-`destroyed` | the page is left (`pagehide`) | as `destroy()` | as `destroy()` | a page that enters the back/forward cache with no call is left as it was |
| `registering` / `registered` | transport `unregistered` | `unregistered` | `unregistered` | — |
| non-`destroyed` | transport `error(20104)` or `error(31205)` | unchanged | `error(err)` (no `tokenWillExpire` until `updateToken`) | — |
| non-`destroyed` | `exp - tokenRefreshMs` reached | unchanged | `tokenWillExpire(device)` (once, next tick if already in window) | — |
| non-`destroyed` | transport `incoming` (idle, or `allowIncomingWhileBusy: true`) | unchanged | `incoming(call)` (`INCOMING`, `pending`) | — |
| non-`destroyed` | transport `incoming` (busy and `allowIncomingWhileBusy: false`) | unchanged | none | transport call ignored |
| `destroyed` | transport `incoming` | unchanged | none | transport call ignored |

As in `the reference SDK` 2.19.1 (`Device.connect`, `isBusy`, `beforeAccept`),
pending invitations can coexist and do not make the device busy. Placing a
call silently ignores pending invitations. Accepting an invitation makes the
device busy before media opens and disconnects any previous active call.
Busy devices ignore new invitations by default so other registrations can answer.

The promise boundary is deliberate: an invalid target, an unreadable token, an
initial microphone or socket failure, and a failure to create/send the initial
INVITE reject `connect()` before a public `Call` exists. Once the INVITE is
sent, ringing, refusal, answer and hangup remain Call events. If an in-process
registrar answers in the same microtask sequence, the SIP transport holds those
events until the caller has had its opportunity to attach listeners. Destroying
the device during setup releases a late transport result without exposing it.

## Call

States (`Call.State` / `CallStatus`): `pending`, `connecting`, `ringing`, `open`, `reconnecting`, `closed`.

- Incoming calls start in `pending` (`direction: "INCOMING"`).
- Outgoing calls start in `connecting` (`direction: "OUTGOING"`).
- A `closed` call is terminal: no further state changes or events are emitted, but for the `error` that follows the `disconnect` of an incoming call whose microphone could not be used.

| Current state | Action / trigger | Next state | Events emitted | Notes |
| --- | --- | --- | --- | --- |
| `pending` | `accept()` | `connecting` | none (awaits media) | `accept(call)` emits once media opens |
| `pending` | `accept()` microphone refused (`31401`) or not opened (`31402`) | `closed` | `disconnect(call)`, `error(err)` | on the call alone; the device has already forgotten it |
| `pending` | `accept()` other media failure | `closed` | `error(err)`, `disconnect(call)` | also raised on the device, with the call |
| `pending` | `reject()` | `closed` | `reject` | notifies caller |
| `pending` | `ignore()` | `closed` | none | silent locally; caller keeps ringing |
| `pending` | `disconnect()` | unchanged (`pending`) | none | no-op; use `reject()` or `ignore()` |
| `pending` | remote cancel | `closed` | `cancel` | — |
| `connecting` | remote ringing | `ringing` | `ringing(hasEarlyMedia)` | — |
| `ringing` | remote ringing | unchanged | `ringing(true)` if early media begins, otherwise none | raised again for early media only once |
| `open` / `reconnecting` / `closed` | remote ringing | unchanged | none | ignored |
| `connecting` / `ringing` | media opens | `open` | `accept(call)` | emitted only on first open |
| `connecting` / `ringing` / `open` / `reconnecting` | `disconnect()` | `closed` | `disconnect(call)` | — |
| `connecting` / `ringing` / `open` / `reconnecting` | remote hangup | `closed` | optional `error(err)`, then `disconnect(call)` | — |
| `open` | media lost (`reconnecting`) | `reconnecting` | `reconnecting(err)` | ignored outside `open` |
| `reconnecting` | media restored (`reconnected`) | `open` | `reconnected` | does not re-emit `accept` |
| non-`closed` | `mute(shouldMute = true)` | unchanged | `mute(isMuted, call)` only if state changed | no-op when `closed` |
| any | `sendDigits(digits)` | unchanged | `error(err)` if transport send fails | returns `void`; throws `InvalidArgumentError` on chars outside `0-9*#w`; no-op when `closed` |
| non-`closed` (with `CallSid`) | `sendMessage(msg)` | unchanged | `messageSent(msgWithSid)` after signalling acceptance, or `error(err)` | returns its generated `voiceEventSid` immediately; throws `InvalidArgumentError` on bad fields, `InvalidStateError` when `closed` or missing `CallSid` |
| `closed` | `accept()` / `reject()` / `ignore()` / `disconnect()` / `mute()` | `closed` | none | no-op |
| `closed` | any transport event or completion of a send started earlier | `closed` | none | ignored |

`sendDigits()` and `sendMessage()` keep their transport work asynchronous internally but return no promise. Transport failures raise `error`; an unawaited send therefore causes no unhandled rejection. Closing a call before its send completes suppresses that send's late `messageSent` or `error`, matching the removal of 's signalling listeners on disconnect.
