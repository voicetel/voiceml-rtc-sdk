# Multi-call controls and media handoff

The SDK's original surface is single-call: `device.connect()` refuses while a call is active, and answering an incoming call replaces the call in progress. The additive controls here let a browser or app hold calls, place or answer a second call, swap between them, run a consultation, and hand a call or its audio to another device. Existing clients keep the single-call behaviour: none of it changes unless the new methods are called.

The platform signalling this SDK uses is SIP over WSS. It carries several concurrent dialogs for a device, an in-dialog re-INVITE that holds a call (`sendonly` / `sendrecv`), `BYE`, an incoming `REFER` that asks this device to call a transfer target, and the take-over credential of `call.connectToken`. It offers no application-initiated consult-transfer completion and no conference mixing to the browser. Controls built on what is absent report `unsupported` with a reason instead of emulating them.

The SDK controls browser calls and media only. Parking, pickup, presence, permissions, conference orchestration and other PBX behaviour stay in the application.

A runnable page demonstrating these controls is [call-controls](../examples/call-controls).

## Capabilities

`device.capabilities` is a frozen map from control name to `{ supported, reason? }`. A control that is not supported names the reason in `reason`. Camera video is a transport capability rather than a device control: `TransportCapabilities.video` enables `device.meeting.startVideo()`; see [meeting-media.md](meeting-media.md).

| Capability | Built-in SIP transport | What it covers |
| --- | --- | --- |
| `hold` | supported | `call.hold(true/false)` and `call.isOnHold()`, with the call's audio isolated |
| `multiCall` | supported | `device.connectAdditional()` on a transport that declares `capabilities.multiCall` |
| `callWaiting` | supported | Receiving and answering a waiting call with `device.answerWaiting()` |
| `swap` | supported | `device.swapCall()` between open calls |
| `consult` | supported | `device.consult()`: hold and place a second call |
| `cancelConsult` | supported | `device.cancelConsult()`: end the consultation and resume the original |
| `completeTransfer` | unsupported | Attended transfer to the consultation target; needs a transfer operation the platform signalling does not offer to the browser |
| `threeWay` | unsupported | Mixing separate calls into one conversation; needs a platform bridge |
| `deviceHandoff` | supported | `device.handoffCall()` to another `Device` with the call's reconnect token |
| `mediaHandoff` | supported | `device.handoffMedia()`: move the device's audio from one call to another |

A custom `Transport` declares what it can carry in its optional `capabilities` (`video`, `hold`, `multiCall`, `mediaHandoff`, `deviceHandoff`). `hold` is supported by default unless `capabilities.hold === false`. `multiCall`, `mediaHandoff`, `deviceHandoff` and `video` require an explicit `true`; when capabilities are omitted, the existing single-call behaviour remains and multi-call/consult/swap/cancelConsult/mediaHandoff/deviceHandoff report unsupported. `SipTransport` declares all five supported, and `completeTransfer` and `threeWay` are unsupported on every transport.

## Results

Every new call control resolves a `CallControlResult`:

```ts
type CallControlResult<T = void> =
  | { status: 'ok'; value?: T }
  | { status: 'unsupported'; reason: string };
```

An `unsupported` result means the capability is not available: nothing was changed and the SDK did not try to imitate the control. Platform failures (a refused re-INVITE, a refused `BYE`, a refused take-over) reject the promise with a `VoiceMLError` as the existing calls do. Invalid state or arguments throw or reject with `InvalidStateError` or `InvalidArgumentError`.

## Call lists

The existing `device.calls` remains every call the device holds. Three snapshots make the multi-call state explicit:

- `device.activeCalls` — calls being set up, or open and not on hold.
- `device.heldCalls` — open calls on hold and isolated from the device's audio.
- `device.waitingCalls` — incoming calls still `pending`, waiting to be answered, rejected or ignored.

## Holding and audio isolation

`call.hold(true)` puts an open call on hold with the existing `sendonly` re-INVITE and `call.hold(false)` resumes it with `sendrecv`. While a call is held:

- the local audio tracks it sends are disabled, so the microphone is not sent to the held call;
- a camera track the SDK added is disabled, so the held call gets no picture; the camera itself stays open;
- its remote audio is paused on every output element, including extra speakers; this device does not play a held call;
- resuming re-enables the tracks and playback, keeping the call's mute state and a camera track the application had disabled itself.

Muting is separate from holding: a muted call still plays what it receives, and a call that is muted before hold is still muted after resume.

The new controls keep at most one open call active: starting, answering, swapping or consulting holds and isolates the others first. Calling `call.hold(false)` directly on two calls yourself can put both off hold; use `device.swapCall()` or `device.handoffMedia()` to move the active call instead.

## Controls

### Holding and swapping

```ts
const first = await device.connect({ params: { To: 'client:alice' } });

// Later, while first is still open:
const result = await device.connectAdditional({ params: { To: 'client:bob' } });
if (result.status === 'ok') {
  const second = result.value;
  // first is now held and isolated; second is the active call.

  await device.swapCall(first);   // hold second, resume first
  await device.swapCall(second);  // hold first, resume second
}
```

`device.connectAdditional(options)` takes the same options as `device.connect()`. It requires the `multiCall` capability and places a new outgoing call while existing calls stay up. Before placing it, every active open call is held. If placing fails, the calls that were held are resumed and the failure rejects. Once the method has returned the call, nothing is resumed by itself: if that call is then refused, unanswered or fails, the held calls stay on hold until you resume one with `device.swapCall(call)` or `call.hold(false)`. A second call cannot be placed while another call is still being set up; `connect()` and `accept()` keep their existing single-call behaviour.

`device.swapCall(call)` makes an open call the active one: every other active call is held, and `call` is resumed if it was held. It requires the `swap` capability. Calls that had to be held go back if resuming the target fails. The controls are serialized, so two swaps requested together run in order and the last requested call ends active.

### Waiting calls

To receive an incoming call while another call is active, set the existing `allowIncomingWhileBusy: true` option on the device. The arrival is raised with `incoming` and stays in `device.waitingCalls`:

```ts
const device = new Device(token, { allowIncomingWhileBusy: true });

device.on('incoming', async (waiting) => {
  // accept() ends the other calls, those on hold too, so look for any of them.
  if (device.calls.some((call) => call !== waiting && call.status() !== 'pending')) {
    const answered = await device.answerWaiting(waiting);
    if (answered.status === 'ok') {
      // The previous active call is held; waiting is now active.
    }
  } else {
    waiting.accept();
  }
});
```

`device.answerWaiting(call, options?)` requires the `callWaiting` capability and a `pending` call of this device. While another call is still being set up, it rejects with `InvalidStateError` and the waiting call stays waiting, as with `connectAdditional()` and `consult()`. Otherwise it holds the active call first, then accepts the waiting call without replacing the others. If the hold is refused, the call stays waiting; if the waiting call is cancelled while the hold runs, the held call is resumed and the method rejects. The call's media opens asynchronously as with `call.accept()`; its `accept` and failure events are unchanged.

### Consultation, cancellation, transfer and three-way

```ts
const consult = await device.consult(original, { params: { To: 'client:carol' } });
if (consult.status === 'ok') {
  const consultation = consult.value;
  // original is held and isolated; consultation is active.

  // End the consultation and resume original:
  await device.cancelConsult(consultation);

  // These report unsupported and change nothing:
  await device.completeConsultTransfer(consultation);
  await device.startThreeWay(original, consultation);
}
```

`device.consult(call, options)` requires the `consult` capability. It holds `call` (and any other active call) and places the consultation as an additional outgoing call. If placing fails, the held calls are resumed. A consultation that fails or is refused after it was returned leaves them on hold: call `cancelConsult()` to resume the original. `device.cancelConsult(consultation)` requires the `cancelConsult` capability: it disconnects the consultation call and resumes the original if it is still open. If the original ended meanwhile — for example on a remote hangup — the consultation is ended and the result is still `ok`; if the consultation ended remotely first, cancelling still resumes the original.

`device.completeConsultTransfer(consultation)` always returns `{ status: 'unsupported', reason }`: completing a consultation transfer is application-coordinated. `device.startThreeWay(first, second)` always returns `{ status: 'unsupported', reason }`: mixing three parties requires a platform bridge, and the SDK does not mix two calls into a three-way conversation. Neither method disconnects, holds or otherwise changes the calls.

### Following a far-end transfer

The built-in SIP transport follows a `REFER` that arrives on an established call. It accepts the referral and sends the target INVITE itself, including the `Replaces` and `Referred-By` information supplied by the referrer. The target INVITE is built from the `Refer-To` user at this device's own registration domain, never at the host the Refer-To names: a `Refer-To` whose host differs is refused locally with `403`, and one with no user part, or with a user or `Replaces` value that decodes to a control character, with `400`, before anything is sent. This does not add an application-level transfer control or any PBX routing policy.

The far end thereby makes this device place an authenticated call to any user or number at its own domain. The application is not asked first and cannot turn this off: it learns of the transfer from `reconnecting`, and can end the call with `disconnect()`, which cancels a target INVITE that is still unanswered.

The existing `Call` object is adopted onto the new dialog rather than replaced:

- `reconnecting` is raised before the target INVITE, and `reconnected` after it answers; there is no second `accept`, and the call's direction and outbound connection ID stay the same.
- `parameters.From` names the transfer target. If the new application-routed call carries a CallSid, it replaces the previous one. A direct extension call stays direct; an application-routed call carries the new target in `To`.
- The old dialog's BYE, CANCEL and final state cannot close the adopted call. Remote media and monitoring move to the new dialog while the microphone selected last and the mute state remain in force, and a call on hold is offered to the target on hold; camera video belongs to the old peer and is stopped, and `device.meeting.startVideo(call)` starts it again.
- Digits and messages sent while the target has not answered are kept, and go out once the call has a dialog again: the target's, or the old one.
- If the target refuses while the old dialog is still established, the SDK restores that dialog and its previous `parameters`, raises a non-fatal `error`, and then raises `reconnected`. A target that gives no response within 10 seconds, or whose answer the browser cannot apply, counts as one that refused. If the signalling connection is lost first, the transfer is given up as well, and `reconnected` waits for the old dialog's own recovery. If the old dialog has already ended, the public call ends with the target's failure.

A second REFER arriving while a referral, media offer or reconnection is already in progress is refused with `486`. Custom transports are unchanged: far-end REFER handling is part of the built-in SIP transport, not a new event or export an application has to consume.

### Device handoff and media handoff

`device.handoffCall(call, targetDevice)` hands an open call to another `Device` of the same identity:

```ts
const handed = await source.handoffCall(call, target);
if (handed.status === 'ok') {
  const newCall = handed.value; // open on target
}
```

It requires the `deviceHandoff` capability on both devices and a call with a `connectToken` (the platform issued its reconnect credential). The target places a take-over call with `target.connect({ connectToken })`; the source call's local audio and playback are isolated while the target takes over, and the source call's audio is restored if the target refuses the handoff or its call ends before opening. The result resolves once the target call is open. The platform owns ending the old dialog; the source call stays isolated until it closes.

`device.handoffMedia(from, to)` moves the device's microphone and playback from one open call to another: `from` is held and isolated, all other active calls are held, and `to` is resumed. It requires the `mediaHandoff` capability and reports unsupported otherwise.

## Recovery and races

- Hold and resume use the existing re-INVITE hold path; a refused re-INVITE leaves the call's hold state unchanged and rejects.
- When `connectAdditional()` or `consult()` rejects, the calls held for it are resumed, in reverse order. A call that fails after the method returned it leaves them on hold; resume with `swapCall()`, `call.hold(false)` or `cancelConsult()`.
- The new controls run one at a time per device, so hold, swap, answer, consult and cancel requests do not interleave on the wire.
- A remote `BYE` ends the call as before: if the active call ends, held calls stay held and can be resumed with `swapCall()`; if a held call ends, the active call is unaffected. Cancelling a consultation whose original or consultation call ended remotely still cleans up and resumes what remains.
- `handoffCall` restores the source audio if the target fails before opening, and leaves the source isolated once the target is open.
