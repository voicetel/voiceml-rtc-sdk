# Push wake and incoming calls

Pass a native push adapter as `sip.push` when constructing `Device`. If
the adapter has no `onNotification` subscription, forward the native
payload to `device.handlePushNotification(payload)`. It returns the
normalized notification, or `null` when unsupported or unrecognized.
Use one delivery path per notification.

- `incomingPush` signals a pending invitation. Show the incoming-call UI
  and retain the notification's `callId`. Wait for `incoming` to accept
  the actual call.
- `device.declinePushCall(callId)` rejects a parked invitation when it
  arrives. After `incoming`, use `call.reject()` instead.
- `callEndedPush` and `wakeTimeout` let the application dismiss pending
  UI. The timeout is 45 seconds without a corresponding invitation. The
  platform tells every device it woke when a call is answered. On the one
  that answered it there is no `callEndedPush`: the `Call` says when it ends.

Let the system ring for the call, and not the page: see
[Ringing sounds](ringing.md).

`unregister()` removes the current SIP binding. It does not opt out of
push. A subsequent incoming-call push requests registration again. On
logout, disable native delivery and destroy the device.

The SDK waits up to five seconds for the initial push registration before
continuing the SIP connection. A late token refreshes the Contact of an
already registered device. `scripts/push-wake/android` is a small Android
application with an adapter for Firebase, and the "Live push wake" workflow
ends its process and has the platform wake it for a call. Verify the wake
with your own adapter, too.

**Turn the SDK's ringtone off in such an application**, with
`device.audio?.incoming(false)`: the system rings, and both would play at once.
See [Ringing sounds](ringing.md).

## The registrar's side

The registrar keeps a push contact for weeks, so that a phone that is asleep
can still be woken, and rings and pushes to every contact there is. The SDK
keeps it at one for each phone:

- The address of the Contact follows from the identity and the push token, so
  an app that was killed and starts again refreshes the contact it had.
- When the token changes, the contact is replaced: the new one is registered
  and the old one removed. This works offline too: the old one is removed
  after the next registration. During a call the address stays, because the
  call is reached through it, and changes once the call is over.
- A page or app that closes leaves the contact in place, since a push has to
  find the phone through it. `device.destroy()` removes it.

`tests/push-bindings.test.ts` covers these against a registrar that tells
contacts apart by their whole address, as the platform's does.
