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
  UI. The timeout is 45 seconds without a corresponding invitation.

`unregister()` removes the current SIP binding. It does not opt out of
push. A subsequent incoming-call push requests registration again. On
logout, disable native delivery and destroy the device.

The SDK waits up to five seconds for the initial push registration before
continuing the SIP connection. A late token can refresh the Contact of an
already registered device. A new token replaces the push parameters sent
in subsequent REGISTER requests. Verify binding replacement and wake on
the deployed registrar with a real adapter before relying on mobile push.
