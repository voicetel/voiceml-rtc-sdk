# Push wake and incoming calls

Pass a native push adapter as `sip.push` when constructing `Device`. An adapter
implements `getRegistration()` (current `PushRegistration` or `null`) and may
implement `onTokenChange(listener)` and `onNotification(listener)`; see the
[push types](api-reference.md#push-wake-types). If the adapter has no
`onNotification` subscription, forward the native payload to
`device.handlePushNotification(payload)`. It returns the normalized
notification, or `null` when unsupported or unrecognized. Use one delivery path
per notification.

## Client Call Notification bridge tokens

A platform `clientNotificationUrl` request may carry `twi_bridge_token` for a
call waiting for a mobile app. Pass the **whole JSON object unchanged** to
`device.handlePushNotification(payload)`. An RFC 8599 adapter is not required
for this manual path. The SDK accepts the compact-JWE token, but does not put it
in the normalized `incomingPush` event: `twi_call_sid` is a platform Call SID,
not the SIP `callId` used by that event.

On the next authenticated SIP REGISTER, the SDK presents
`X-VoiceML-Bridge-Token` once. The initial unauthenticated challenge request,
later refreshes, INVITEs and unregistration never inherit it. A claim is
consumed when its authenticated request is constructed, so a lost response or a
BFCache/socket retry does not replay it. Distinct waiting calls use separate
registrations in arrival order; duplicate delivery of one token creates one
claim. A pending claim is tied to the account and identity that received it and
is discarded on unregister or destroy. A new bridge token wakes again even for
the same caller within the 120-second window after the platform consumed the
earlier wake, because each token is a distinct waiting call.

A type-less APNs VoIP wake without a bridge token or Call-ID cannot be told
apart from a late copy after its INVITE consumed it: within that 120-second
window, another wake for the same caller (or one naming no caller fields) is
treated as a late copy and does not wake the transport again. Use a Call-ID or
a bridge token when the platform can supply one.

After successful platform redemption, the waiting invitation arrives as an
ordinary `incoming` call. The identity's registered contacts may ring, and the
registration's validity—not the short-lived mobile socket—controls how long the
redeemed call can ring. Invalid, expired, consumed or already-ended claims do
not produce a synthetic call or a new public error. This terminal behavior is
provisional.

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
already registered device. The [Capacitor](../examples/capacitor) and
[Electron](../examples/electron) directories are runnable app-shell starting
points; they do not bundle a native push adapter or wake application. The
offline binding tests cover the SDK's side of push wake; there is no bundled
wake application in this repository. Verify the wake on your target Android
and iOS devices with your own native adapter as part of your mobile push matrix.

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
