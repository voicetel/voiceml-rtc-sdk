# Multi-call controls and media handoff

The SDK's original surface is single-call: `device.connect()` refuses while a call is active, and answering an incoming call replaces the call in progress. The additive controls here let a browser or app hold calls, place or answer a second call, swap between them, run a consultation, and hand a call or its audio to another device. Existing clients keep the single-call behaviour: none of it changes unless the new methods are called.

The platform signalling this SDK uses is SIP over WSS. It carries several concurrent dialogs for a device, an in-dialog re-INVITE that holds a call (`sendonly` / `sendrecv`), `BYE`, and the take-over credential of `call.connectToken`. It offers no in-dialog transfer and no conference mixing to the browser. Controls built on what is absent report `unsupported` with a reason instead of emulating them.

The SDK controls browser calls and media only. Parking, pickup, presence, permissions, conference orchestration and other PBX behaviour stay in the application.

## Capabilities

`device.capabilities` is a frozen map from control name to `{ supported, reason? }`. A control that is not supported names the reason in `reason`.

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

A custom `Transport` declares what it can carry in its optional `capabilities` (`hold`, `multiCall`, `mediaHandoff`, `deviceHandoff`). A transport that declares nothing keeps the existing single-call behaviour and reports the new controls unsupported. `SipTransport` declares all four supported, and `completeTransfer` and `threeWay` are unsupported on every transport.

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
- its remote audio is paused on every output element, including extra speakers; this device does not play a held call;
- resuming re-enables the tracks and playback, keeping the call's mute state.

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

`device.connectAdditional(options)` takes the same options as `device.connect()`. It requires the `multiCall` capability and places a new outgoing call while existing calls stay up. Before placing it, every active open call is held. If placing fails, the calls that were held are resumed and the failure rejects. A second call cannot be placed while another call is still being set up; `connect()` and `accept()` keep their existing single-call behaviour.

`device.swapCall(call)` makes an open call the active one: every other active call is held, and `call` is resumed if it was held. It requires the `swap` capability. Calls that had to be held go back if resuming the target fails. The controls are serialized, so two swaps requested together run in order and the last requested call ends active.

### Waiting calls

To receive an incoming call while another call is active, set the existing `allowIncomingWhileBusy: true` option on the device. The arrival is raised with `incoming` and stays in `device.waitingCalls`:

```ts
const device = new Device(token, { allowIncomingWhileBusy: true });

device.on('incoming', async (waiting) => {
  if (device.activeCalls.length > 0) {
    const answered = await device.answerWaiting(waiting);
    if (answered.status === 'ok') {
      // The previous active call is held; waiting is now active.
    }
  } else {
    waiting.accept();
  }
});
```

`device.answerWaiting(call, options?)` requires the `callWaiting` capability and a `pending` call of this device. It holds the active call first, then accepts the waiting call without replacing the others. If the hold is refused, the call stays waiting; if the waiting call is cancelled while the hold runs, the held call is resumed and the method rejects. The call's media opens asynchronously as with `call.accept()`; its `accept` and failure events are unchanged.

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

`device.consult(call, options)` requires the `consult` capability. It holds `call` (and any other active call) and places the consultation as an additional outgoing call. If placing fails, the held calls are resumed. `device.cancelConsult(consultation)` requires the `cancelConsult` capability: it disconnects the consultation call and resumes the original if it is still open. If the original ended meanwhile — for example on a remote hangup — the consultation is ended and the result is still `ok`; if the consultation ended remotely first, cancelling still resumes the original.

`device.completeConsultTransfer(consultation)` always returns `{ status: 'unsupported', reason }`: the platform SIP signalling supported by the SDK has no transfer operation. `device.startThreeWay(first, second)` always returns `{ status: 'unsupported', reason }`: mixing three parties requires a platform bridge, and the SDK does not mix two calls into a three-way conversation. Neither method disconnects, holds or otherwise changes the calls.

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
- A second call or consultation that fails to set up resumes the calls held for it, in reverse order.
- The new controls run one at a time per device, so hold, swap, answer, consult and cancel requests do not interleave on the wire.
- A remote `BYE` ends the call as before: if the active call ends, held calls stay held and can be resumed with `swapCall()`; if a held call ends, the active call is unaffected. Cancelling a consultation whose original or consultation call ended remotely still cleans up and resumes what remains.
- `handoffCall` restores the source audio if the target fails before opening, and leaves the source isolated once the target is open.
