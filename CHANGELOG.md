# Changelog

Notable changes to this package. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.9] - 2027-01-02

### Fixed

- **Escape no longer spends the retry of refused call audio.** When the browser
  wants a user gesture to play or to choose a speaker, a key press it does not
  count as one left the call silent or on the default speaker. The SDK now waits
  for the next gesture.
- **Joining a meeting no longer waits for every network candidate.** Where the
  browser did not finish looking for them, publishing and receiving each
  started up to 5 seconds late. The first candidate reachable from outside is
  now enough.
- **A video format the browser cannot decode no longer costs the sound.** The
  media service refused audio and video together. The audio is now received on
  its own and the missing video is reported. Cameras and shared screens prefer
  VP8, which every supported browser decodes. The refusal is recognized by
  its HTTP status, also when the service hides the reason behind 503, and only
  the video it is about is given up.

### Added

- **A failed meeting media connection says what the browser saw.** Its `error`
  has `media`: the side, the states, and the candidate counts, without
  addresses. A closed event socket has none.

## [0.10.8] - 2027-01-01

### Fixed

- **Media setup failures keep their reason.** When sip.js terminates an outgoing
  INVITE or an incoming accept while the browser cannot apply a media
  description, the call now reports the mapped error after disconnect instead
  of losing it as a bare hangup.
- **A subscription that ends with an unreadable reason is asked for again.** A
  custom transport that gave a reason that is not text left the entry showing
  its last state for good.

## [0.10.7] - 2027-01-01

### Fixed

- **A lamp or contact that is gone is not asked for without end.** When the
  platform ends a subscription and says not to subscribe again (`rejected`,
  `noresource` or `invariant`), the entry is now `refused`, as after 403 or 404.
- **A subscription that keeps ending is asked for less and less often.** One that
  the platform accepted and ended soon after was asked for every 2 seconds. The
  wait now starts over only once it has stayed active for a while.
- **A microphone or camera chosen before joining is the one that is used.**
  Starting the preview with another device while one was on reported `ok` and
  kept the first.
- **Meeting audio can go back to the system's speaker.**
  `setOutputDevice('')` chooses the default output instead of failing.
- **A meeting's usage report stays small.** Streams that have ended are no
  longer kept in its account of received bytes.

## [0.10.6] - 2027-01-01

### Fixed

- **A refused lamp or contact stays listed.** Past `maxSubscriptions` refused
  watches, `lines` and `entries` lost step with what the device still held. The
  one refused longest ago is now forgotten first, and watching it again asks the
  platform once more.
- **A meeting reports received bytes once.** When one received stream ended, the
  bytes already reported for all the others were reported again.
- **A change of output device reaches everyone in a meeting.** A participant
  whose sound arrived during the change stayed on the previous device, and two
  changes at once could leave the sound on both.
- **Two calls from the same caller each wake the phone.** A push with a new
  bridge token was taken for a late copy of the caller's previous wake, or was
  merged with it while both calls were waiting. An arriving call now also uses
  up one waiting wake instead of all of them.

## [0.10.5] - 2026-12-31

### Fixed

- **A meeting replaces a media connection that fails.** Only a lost event socket
  started a reconnect, so the others saw a participant without picture and sound
  until the page was reloaded. A connection that never comes up is noticed too,
  and reported.
- **A meeting waits for its receiving connection before it changes it.** The
  service held such a request back until it timed out.
- **A screen share goes on through a reconnect.** The SDK stopped it once the
  session was connected again.
- **A camera or screen share started right after a reconnect is no longer
  cancelled.** The SDK turned it off again because it had been off before.
- **The microphone, the camera and a screen share can be turned off while a
  meeting reconnects.** The SDK refused it, and the capture stayed live.
- **Turning a source off acts at once.** It waited for a publish or reconnect
  step that was already running.
- **Refused watches no longer pile up.** The device kept every watch the
  platform had refused for good, for as long as it lived. It now keeps at most
  `maxSubscriptions` of them for each event package.

## [0.10.4] - 2026-12-31

### Added

- **A custom transport can say that it gave up a publication.**
  `TransportPublication.live`, optional, is false then, and
  `device.presence.published` is null.

### Fixed

- **Lamps, voicemail and presence work without `sip.domain`.** The device
  subscribed and published from the alias its token names, and the platform
  answered 404, so every watch was `refused`. It now uses the address the
  platform names with the registration.
- **A published status stays published when a refresh fails.** One refusal or
  lost answer ended the refreshes, and the status expired while
  `device.presence.published` went on reporting it. It is now tried again up to
  ten times with back-off. After that, or after 403 or 404, `published` is null
  and a warning is logged.
- **A status that is withdrawn while a change is under way is removed.** The
  removal quoted the entity tag from before the change, and the status could
  stay for up to an hour. One removed because another user took the device is
  now removed at the old user's address.
- **A meeting publish that meets a reconnect is tried again.** The service
  refuses it with `409` when the session was opened again meanwhile. The
  microphone and camera chosen before joining were stopped for it.
- **A camera adopted from the preview is asked for the policy's size and
  rate.** It stayed at the preview's 640x360.
- **A meeting reports the microphone and camera state it publishes**, and keeps
  the user's own mute choice across a reconnect.
- **A meeting is left when its page closes**, and the first reconnect attempt
  starts after 250 ms, so that a page going away does not join again.
- **A failed meeting publish leaves nothing behind.** Each attempt added an
  inactive media section to the connection.
- **A listener that throws no longer stops the SDK's own work** in meeting
  events, meeting media, the recorder and the volume polling of
  `device.audio`. Its error is reported as uncaught.

## [0.10.3] - 2026-12-31

### Added

- **A meeting's own tracks, for a self view.** `session.localTracks` lists the
  microphone, camera and shared screen this participant publishes, each with a
  stream ready for a video element, and `localTracks` is raised when one starts,
  ends or is replaced. The meeting example shows a camera started or changed
  after joining.
- **The token server example can allow direct calls.** Set
  `VOICEML_ALLOW_DIRECT_CALLS=true`; it is off by default.

### Fixed

- **A meeting keeps its publish connection when a microphone, camera or screen
  share ends.** Ending a publication deactivates its transceiver in place
  instead of stopping it, so the next offer keeps the BUNDLE and ICE transport
  the SFU knows. Previously a host-muted microphone that was published again,
  or a camera stopped and started again, reset the browser connection; the
  SFU lost the session and could not subscribe to the new track.
- **A device switch in a meeting that completes after leaving stops the new
  capture.** The camera or microphone it had opened kept running.

## [0.10.2] - 2026-12-30

### Fixed

- **Presence shows `unknown` when nobody publishes any more.** A notification
  with no document and no `Content-Type` was dropped, so the last status stayed
  on screen.
- **A voicemail watch that is refused at once says so.** `device.voicemail`
  raises `change` with `subscription: 'refused'` even when nothing was known
  before; `state` stays `null`.
- **`device.meeting.startVideo()` replaces a camera that has ended.** With an
  unplugged camera still on the call it reported success and sent nothing.
- **A meeting preview that cannot be published is reported.** The session
  raises `error` after `connect()` has resolved; the failure was discarded.
- **A meeting recording in which nobody is heard has data.** The recorder gave
  no parts when neither the participant nor anyone else had audio.

### Documentation

- Which calls stay on hold when an additional call fails, what a preflight test
  reports for an unanswered call, when device lists are empty, what a meeting
  recording leaves out, and that direct calls carry no in-call messages.

## [0.10.1] - 2026-12-30

### Added

- **The SIP transport holds event subscriptions and a presence publication.**
  `SUBSCRIBE` dialogs, the `NOTIFY` requests they are answered by and `PUBLISH`
  requests are authenticated with the device's token, refreshed before they
  expire, made again after the socket is replaced or the token is updated, and
  released on close and destroy. The `Transport.subscriptions` seam and its
  `subscriptions` and `publish` capability flags let a custom transport carry
  them, and one without them reports the feature unsupported; a subscription
  manager caps the watches and asks for an ended one again with a back-off.
  The first notification of a dialog, also of one made again, carries
  `initial: true`. Where a registration is wanted, subscriptions and
  publications wait for its answer on each connection, because the platform
  takes them only from a registered device.

- **Busy lamp field: `device.blf`.** `watch(['1001', '1002'])` follows
  extensions in the device's own domain, `lines` holds each one as `idle`,
  `ringing`, `busy` or `unknown` with the direction of its newest call, and
  `line` is raised when one changes. A line is `unknown` until the platform has
  said, and while its subscription is over; an ended subscription is asked for
  again by itself. The `maxSubscriptions` option, 50 by default, now caps the
  watches, and `updateOptions` changes it.

- **Voicemail waiting: `device.voicemail`.** `watch()` follows the device's own
  address, `state` says whether messages are waiting with the counts the
  platform gives, new, old and urgent, and `change` is raised when that differs.
  The state is kept while the subscription is made again. A device that takes
  another identity forgets the state and watches its new address.

- **Presence: `device.presence`.** `watch(['alice', 'bob'])` follows the status
  users publish, `available`, `away`, `busy`, `dnd` or `offline`, with a note,
  and is `unknown` for a user nobody has published for: the platform does not
  say who is registered. `publish({ status, note })` publishes the signed-in
  user's own, which `unpublish()`, `unregister()` and `destroy()` remove. A
  published status does not change how calls are delivered.
  All three are described in [docs/presence.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/presence.md).

- **Runnable examples for every feature.** Six new pages under
  [examples](https://github.com/voicetel/voiceml-rtc-sdk/tree/main/examples)
  show `device.messages` (`text-messages`), `device.blf`,
  `device.voicemail` and `device.presence` (`presence`), hold, waiting calls,
  swap and consult (`call-controls`), preflight, audio devices, diagnostics
  and feedback (`preflight-and-audio`), camera video and in-call messages
  (`call-video-and-messages`), and the standalone meeting client (`meeting`).
  The documentation pages link to the matching runnable page.

### Fixed

- **A meeting snapshot that lowers the budget mode stops the local camera and screen share.**
  A `mode` event did, but a `snapshot` event with `audio_only` or `blocked` only
  changed what `policy` and `participants` report and left the publications
  running. The VoiceML service sends neither today.

- **The XML reader refuses characters outside XML 1.0's Char range, literal or referenced.**
  Numeric references and literal characters in text, attributes, CDATA,
  comments, processing instructions and names that are surrogates, U+FFFE/U+FFFF
  or C0 controls other than tab, LF and CR are no longer accepted, and the
  reader never emits lone surrogates; the boundary characters of the Char
  production, U+0085 and surrogate pairs still parse.

- **Re-watching in a new domain before an old watch's retry is no longer refused by the watch cap.**
  The cap now counts only the watches that remain after a re-watch in the new
  domain replaces the ended watches of the old one, so a full set of lamps or
  entries can be watched again without first waiting for the retry to make the
  old watches refused. A watch that is genuinely over the cap is still refused
  as a whole.

- **Re-watching a target in a new domain no longer leaves an old watch's retry turning its lamp or entry refused.**
  A watch from the domain the device left that had ended and was waiting to be
  asked for again is let go when the same target is watched in the new domain.
  Its retry can no longer announce `refused` over the active watch, and
  `unwatch()` no longer leaves that stale record behind.

- **A watch or a status made before the first registration is answered stays the same one after it.**
  A device without `sip.domain` learns its domain's own name with that answer.
  A watch made earlier was then not found by `unwatch()`, was made twice by a
  second `watch()` and was refused for good when it had to be asked for again,
  and `presence.published` was null while a status was published. Watches also
  survive a token for another user of the same domain whose registration is slow
  to be answered, a status is not published for a user who took the device while
  it waited, and `unwatch()` removes an entry of a domain the device has left.
  A custom transport can give `TransportSubscriptions.domain` and `ready()` for
  the same.

- **A participant muted by a host is heard again after unmuting.**
  The service closes the publication of a microphone a host mutes, but unmuting
  only enabled the local track, so the participant looked unmuted and stayed
  silent. The capture is now kept and the next `setMicrophoneEnabled(true)`
  publishes it again; `micMuted: false` is reported only when that worked.
  Another source that starts meanwhile does not publish the microphone, and a
  reconnect brings it back muted.

- **A publish or unpublish negotiation in flight when the meeting closes sends nothing afterwards.**
  The close ends its wait for ICE gathering at once, so the timer no longer
  outlives `destroy()`, and each awaited step is followed by a check that the
  session is still open: nothing is sent, applied or reported, and the start or
  stop reports the closed session.

- **A meeting capture that waits on the user no longer holds the publisher's queue.**
  The capture of a camera, a screen or a microphone runs outside the queue and
  only the step that applies its result is queued, so mute, a forced removal and
  recovery after a lost socket take effect while a permission prompt or a screen
  picker is still open. A mute that arrives while the microphone is captured
  applies to the new track, and a late stream is published once or stopped, never
  both.

## [0.10.0] - 2026-12-29

### Added

- **Meeting remote tracks, audio output, lobby/notice and pre-join preview.**
  `MeetingSession.remoteTracks` exposes frozen `MeetingRemoteTrack` objects
  with one stream per track and emits `trackSubscribed`/`trackUnsubscribed`;
  remote audio plays automatically through `MeetingPlayback` unless
  `playAudio: false`, and `setOutputDevice()` applies `setSinkId` to current
  and later output elements. The session emits `lobby` and `notice` events,
  treats `not_configured` as terminal, and supports `Meeting.createPreview()`,
  `Meeting.listDevices(kind?)` and the `preview` connect option so a session
  adopts live pre-join tracks without a second capture prompt. `MeetingRecorder`
  declares `mimeType`, and the new public types are exported. Host moderation
  endpoints are documented as plain dashboard requests. See
  [docs/meetings.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/meetings.md).


- **An unattended browser call suite against a mock SIP edge.** Beside the unit tests and the live suite, the built browser bundle now runs in a real Chromium with two phones calling each other through a mock SIP edge on loopback (`npm run test:call`), also in a container with no network (`npm run test:call-docker`); twelve scenarios are checked on the wire and in the phones. It is a gate before the live suite, not a substitute for it: its media is browser to browser.

### Fixed

- **Preflight reports a refused microphone as failed.** When the built-in transport resolves `connect()` with a call that then ends with microphone error 31401 or 31402, `runPreflight()` now records that error and raises `failed` with it instead of `completed` with an empty report.

- **The preflight signaling deadline no longer expires while the microphone permission prompt is open.** `signalingTimeoutMs` pauses during `getUserMedia()` acquisition and resumes afterward, so a late but granted permission does not fail the test with a signaling timeout.

- **Meeting signaling requests, event-socket opening and `leave()` are bounded.** Every `/meet/v1` request now has a 10-second deadline through an `AbortSignal` and fails as `unavailable` when it does not settle, so recovery's exponential backoff takes over instead of waiting forever. Opening the event WebSocket has a 10-second deadline, `leave()` stops waiting after 2 seconds and closes locally, a receiver reset releases the old subscription chain immediately, and destroying a session aborts its pending requests and clears their timers. A missing `pong` is documented as relying on the browser's close event until the specification requires one.

- **Failed meeting subscriptions now retry and report instead of leaving a participant unheard.** Reconciles retry retryable failures with exponential backoff from 500 ms to 10 seconds, emit one session `error` with the service's code after two consecutive failures, and reset on success, `reset()`, terminal state or `destroy()`. A failed answer unsubscribes its staged media identifiers before retrying, a failed unsubscribe is resent, and a subscribe response missing one media identifier keeps the valid tracks and retries only the missing one.

- **Meeting camera layers follow the active speaker.** A new active speaker is debounced for 250 ms and then sends `/meet/v1/layers` to move the default high camera layer, without overriding an application `setLayer()` choice and without sending in audio-only mode or while a screen is shared.

- **A received delivery receipt can no longer stall the page.** `parseReceipt`
  parsed its `message-id` with ambiguous nested whitespace quantifiers that
  backtracked cubically on an unterminated element; it now captures the value
  linearly and trims it, so a long malformed receipt body is handled promptly.
- **A CPIM envelope with a non-default IMDN namespace prefix keeps its message ID and receipts.**
  `parseCpim` resolves `Message-ID` and `Disposition-Notification` through the
  prefix bound to `urn:ietf:params:imdn` (falling back to `imdn`), and
  `docs/messaging.md` and `TextMessage.id` now state that a bare text without a
  CPIM `Message-ID` uses the request's `CSeq:Call-ID`.

## [0.9.0] - 2026-12-28

### Added

- **Standalone meeting rooms: `Meeting`, `MeetingSession`, `MeetingError` and `MeetingState`.** A new browser client on the vendor-neutral `voiceml-meeting/v1` contract, separate from `Device`, `Call` and `device.meeting`. `Meeting.connect({ url, token, audio, video })` opens the HTTP session and event WebSocket, keeps a frozen room model (`participants`, `local`, `policy`, `capabilities()`), and exposes ordered `state`, `participants`, `track`, `speaker`, `chat`, `reaction`, `hand`, `recording`, `mode`, `muted`, `removed`, `ended` and `error` events. Methods publish and remove microphone, simulcast camera and screen share (with optional screen audio), switch capture devices, choose video layers, raise hands, send chat and reactions, and leave or destroy the session. HTTP and signaling failures map to stable `MeetingError` codes with optional status and cause; the browser's global `fetch` is invoked with its global receiver. See [docs/meetings.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/meetings.md).

- **Meeting media publishing, receiving and recovery.** The publisher captures within the server policy, sends microphone audio and simulcast high/low camera encodings, publishes screen video and screen audio at one layer, swaps cameras and microphones on active senders, mutes locally, stops tracks on failure/removal/leave/destroy, and applies forced mute and restricted budget modes (`audio_only`/`blocked`). The subscriber subscribes remote audio in every mode and video only in `normal` mode, selects high/low layers automatically for the active speaker and shared screen or through `setLayer()`, answers subscription offers, reports received bytes and seconds every 10 seconds, and reports local speaking transitions. Socket loss moves the session to `reconnecting`, opens a fresh session and event socket, restores active publications without duplicates, reapplies forced local state, retries with exponential backoff from 500 ms to 10 seconds, and ends on terminal answers.

- **In-browser meeting recorder.** `session.createRecorder()` returns a `MeetingRecorder` that mixes the local microphone and every received audio track through Web Audio, draws the shared screen or active-speaker camera at 640x360, and encodes both with bounded-bitrate `MediaRecorder` parts delivered in order every 2 seconds as `data` Blob events. `start()` and `stop()` are idempotent, `stop()` delivers the final part and cleans up all nodes/tracks/canvas/timers, session close stops an active recorder, and a browser missing `MediaRecorder`, Web Audio, `MediaStream` or canvas gets an `unsupported` recorder with a reason.

- **Meeting documentation and real-browser checks.** Added `docs/meetings.md` with a usage guide, signaling contract summary, API reference and known limits; updated README features, API overview, examples and documentation links. Added headless Chromium and Firefox checks using fake cameras/microphones against the fake meeting server, covering session open, capture publish/unpublish, device selection, state/chat/reactions, room events and leave; Safari and mobile browsers remain unverified. Package, declaration and browser-bundle export checks cover the meeting surface.

### Fixed

- **`call.hold()` asked for while the platform is changing the call's media now waits for its turn.** The platform sends both ends a re-INVITE as it connects them, and a hold or resume in that moment was refused at once with `A re-INVITE is already in flight; try again.` It now goes out when that exchange is over, and is offered again up to twice when the two offers cross (`491`). It is still refused, with the call left as it was, when the exchange does not end within 3 seconds. Camera changes wait the same way.

- **A hold offer the platform refused is taken back.** It stayed in the browser's connection as a standing local offer, in the way of the next hold, resume or camera change.

## [0.8.1] - 2026-12-26

### Added

- **`Device.EventName` now includes the push wake events.** `IncomingPush`, `CallEndedPush` and `WakeTimeout` join the static event-name map alongside the existing device events.

- **Incoming SIP display names are exposed as `call.parameters.DisplayName`.** The SIP `From` display name is sanitized (controls, quotes and backslashes removed, whitespace collapsed, 2–64 code points) and exposed separately without changing `parameters.From`, caller identity or routing; blank, one-character and anonymous callers get no `DisplayName`. This is an additive field awaiting interface-contract approval before the dashboard uses it.

### Changed

- **Complete public API reference and documentation corrections.** Added [docs/api-reference.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/api-reference.md) covering all exported classes, options, accessors, events, errors, push types and the transport seam. Corrected stale statements about `edge`/`'roaming'`, `Device.runPreflight()`, build outputs, `device.audio` availability, preflight defaults, messaging fields, multi-call capability defaults, audio diagnostics and nonexistent live workflows. Links to repository-only documentation in README and CHANGELOG now use GitHub URLs so they work from the npm tarball.

### Fixed

- **A far-end transfer now moves the existing Call to the new party.** The built-in SIP transport accepts an established dialog's REFER and follows its target, including a Refer-To `Replaces` value and `Referred-By`. The target INVITE is rebuilt from the Refer-To user at this device's own registration domain; a foreign host is refused locally with `403` and a missing user with `400`, so a REFER can never direct an INVITE at another domain. A `Replaces` value that decodes to a control character (an encoded CR/LF would add header lines of the far end's choosing to the target INVITE), or does not decode, is refused with `400` before any INVITE is sent. The same public `Call`, direction and outbound connection ID remain in place, with no second `accept`; `reconnecting` precedes the target INVITE and `reconnected` follows its answer, `parameters.From` names the new party, and an application-supplied new CallSid replaces the old one. Direct extension calls remain direct, application-routed calls carry the new target in `To`, and a superseded dialog's BYE cannot close the adopted call. If the target refuses while the previous dialog is still alive, that dialog and its party are restored with a non-fatal `error` followed by `reconnected`. Application-initiated `completeConsultTransfer()` remains unsupported.

- **Hanging up during a far-end transfer cancels the INVITE to its target.** On a call that was originally incoming the target INVITE was never cancelled, so the target went on ringing and its media handler kept the microphone. It is now cancelled whichever way the call was placed, its media is closed at once, and a target that answers all the same is hung up on without opening any media.

- **Digits and messages sent during a far-end transfer are delivered when it is over.** They were kept for an answer that had already come once, so their promises never settled and every later `sendDigits()` on the call waited behind them. They now go out in order on the dialog the call goes on in: the new party's, or the previous one when the target refuses.

- **A refused far-end transfer leaves the call's recovery working.** The watch on the connection state and the volumes stayed on the refused target's closed connection, so a later loss of media raised no `reconnecting` and started no ICE restart. Both return to the previous connection, and a failure it had while the target rang is recovered then. The media of a target that has not answered no longer starts a restart, nor ends the call.

- **A transfer target whose answer cannot be applied leaves the call with the previous party.** sip.js hangs up on such an answer and still reports it as accepted, so the call moved to a dialog that was already over and stayed `open` with nobody on it. It is now a refused transfer: the previous dialog, its `parameters`, codec and reconnect token are restored. They are restored after any other refusal too, where a target that had named its own CallSid while it rang left it behind.

- **A call whose microphone was changed keeps one after a far-end transfer.** The change marked the call as needing no microphone of its own for good, so the dialog of the new party was given an empty stream and sent nothing. That dialog now opens the input selected last, which also stands over the constraints the call was placed or accepted with. After a refused transfer the previous dialog keeps its microphone and does not open it again.

- **A far-end transfer nobody answers for returns to the previous party.** When the platform gave no response at all to the target INVITE within 10 seconds, the whole call ended, the healthy previous dialog included. It is now a refused transfer: the INVITE is cancelled and the previous dialog restored. A socket lost while the target is being called gives the transfer up too, and the previous dialog is recovered on the next socket as for any other call.

- **The state of a call follows it through a far-end transfer.** A call on hold is offered to the new party on hold, where it used to report `isOnHold()` over a dialog that was not; after a glare the call waits as the side that placed the new dialog; and a `Refer-To` whose user decodes to a control character is refused with `400` instead of appearing in `parameters.From`. The behaviour of a far-end transfer, which an application cannot veto, is described in [docs/multi-call.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/multi-call.md#following-a-far-end-transfer).

- **A malformed payload in a remote description cannot break a call.** The first audio payload the far side names was put into a regular expression as it was, so a token like `(` threw while an incoming call was taken or an answer applied, and a crafted one could hang the page. Anything but a payload number now names no codec.

- **An offer of the far side no longer lifts a hold.** A re-INVITE that arrived while the call was held here was answered `sendrecv`, so the platform took the call for resumed while `isOnHold()` stayed true. It is answered `sendonly`, or `inactive` when the far side holds too, until the call is taken off hold, and the microphone is sent again then.

- **Starting the camera again no longer grows the call.** Each `startVideo()` after a `stopVideo()` added another video section to every later offer, and the old ones stayed for the rest of the call. The camera is now sent in the section the last one left.

- **A hold whose answer the browser cannot apply is a failure.** sip.js hangs up over such an answer and still reports the re-INVITE as accepted: `hold()` resolved, and the call ended as if the far side had hung up. `hold()` now rejects, and the call ends with `disconnect`, then `error` (53405), after an ICE restart or a recovery offer as well.

- **A `Referred-By` from a transfer is sent on as one plain address.** The value of the far end's `REFER` was copied into the `INVITE` to the transfer target as it was, line breaks included, so a folded value could add headers of the far end's choosing. Only its SIP address is now sent, without display name or parameters, and nothing when there is none.

- **A held call gets no camera picture.** `call.hold()` and `device.handoffMedia()` silenced the microphone and left the camera sending, `sendonly` as a hold is. The camera track the SDK added is now disabled while the call is held or isolated, and enabled again on resume unless the application had disabled it. A camera started on a held call sends nothing until then.

- **The camera can be started again after a far-end transfer.** The transfer stops the camera with the old connection, but `device.meeting.startVideo(call)` still took it for active: it answered `supported` and sent no video, until `stopVideo()` was called first.

- **`unregister()` settles when the device is destroyed.** `destroy()` while the registrar had not answered the un-`REGISTER`, or a refresh that `unregister()` waited for, left its promise pending for ever. It now resolves, as the registration is given up either way; so does one that is overtaken by a token for another identity.

- **A registrar's `Retry-After` is honoured when the page wakes, and is an hour at most.** Each `online` event, and each return to the page, sent a `REGISTER` at once to a registrar that had asked to be left alone. The socket is still reopened then, and the `REGISTER` follows when the time is over; an explicit `register()` is sent at once and ends the wait. A `Retry-After` of more than 24.8 days no longer sets off a timer every millisecond.

- **A token for another identity is used at once when the connection drops during a registration.** The device registered the old identity again with the old token, and only then changed over. The next `REGISTER` is now for the new identity, with one `registering` and one `registered`.

- **A failed attempt to open the connection is reported once.** When `register()` and `connect()` waited for the same attempt, or a `register()` joined a reconnect under way, `error` was raised as 31000, 31005, 31005. It is now one 31000 and one 31005 for each attempt, however many wait for it.

- **A tab restored from the page cache does not share its address with another tab.** Where another tab had taken over the kept address meanwhile, the restored one registered under it as well. It now takes an address of its own.

- **`call.removeAllListeners()` no longer cuts a call off from its device.** It took the device's own listeners as well: the ringtone went on after the call was accepted, `device.audio` lost the mute state, a token error did not reach the device, and an `error` of the call was thrown. `call.listenerCount('error')` is now 0 on a fresh call.

- **A call handoff rejects with the reason it failed for.** Where the target call of `device.handoffCall()` could not open its microphone, or lost its media, the promise rejected with a bare `InvalidStateError`.

- **`device.answerWaiting()` refuses while another call is being set up.** That call cannot be held, and opened beside the one just answered with both on the microphone. It now rejects with `InvalidStateError`, as `connectAdditional()` and `consult()` do, and the call stays waiting.

- **A long-lived device lets go of consultations that have ended.** One that ended by a hangup, and not by `cancelConsult()`, was kept with its original call until the device was destroyed.

- **Removing an audio processor keeps the call's audio when the microphone cannot be opened again.** The processed stream was stopped first, and a capture that failed left the call silent.

- **`inputVolume` and the microphone test work with an audio context that starts suspended.** The context is resumed; where the browser keeps it suspended, the test says that it could not measure and no longer reports a silent microphone.

- **A negative count of lost packets no longer reaches the samples.** A sample's total loss, and its fraction, are 0 at least.

- **A text that only starts like a delivery receipt is delivered.** A message body that opened with `<imdn` was taken for a receipt and dropped, whatever followed.

- **A read receipt is not sent for a text the application refuses.** `markRead()` called in the text handler waits until the handler has taken the text. A media type that is not of the form `type/subtype` is not taken for one.

- **One push without a call ID is one wake.** Copies of it, before the call arrives or after, armed further wakes, and a `wakeTimeout` came for a call already there.

- **The documented CDN URLs load again.** The README and the browser-bundle guide pinned 0.8.1, which was not on npm, so their jsDelivr and unpkg URLs answered `404`. They name the newest version on npm.

- **A new token starts the quality samples again.** After the platform had refused a batch they stayed off for the life of the device; a new token or endpoint now gives them another try.

- **A page that enters the back/forward cache lets go of what it was waiting for.** An `unregister()` under way stayed pending, and rejected with an `error` (31003) half a minute after the page was back; it now resolves as the connection closes. A token for another identity that waited for a `REGISTER` had the old identity registered once more first; the page now registers the new one alone. A page whose old connection was slow to close no longer waits for the `REGISTER` that went down with it.

- **`callEndedPush` is no longer raised on the device that answered.** The platform's push that a call was answered could arrive between `accept()` and the call's opening, and was then reported for the device's own call. A call counts as answered here from the moment it is accepted.

- **`updateToken()` refuses an unreadable token before the first connection too.** It replaced the token without a word, and the next `register()` failed. It now raises `error` (20101) and keeps the token there was, as it does on a connected device.

- **A new push token no longer repeats the error of an expired access token.** While registration was paused for the expired token, each push token change raised `registering`, `unregistered` and `error` (20104) again. Nothing is raised now until `updateToken()`, which registers the newest push token.

- **A `userAgentString` with a control character is refused.** A line break in it added a header to every SIP request. `SipTransport` now throws `InvalidArgumentError` at construction.

- **A call that sends a file stays off the microphone.** On a device with a `fileInputStream`, `setAudioConstraints()`, `unsetAudioConstraints()`, a local audio processor or a headset plugged in opened the microphone and switched the live call to it. Constraints and a processor are now kept for a microphone opened later, and only `setInputDevice()` replaces the file. A `deviceId` given to `setAudioConstraints()` is ignored in every case.

- **A preflight test with `fakeMicInput` ends when its call is not answered.** Its twenty seconds began with the answer, so a test call that only rang went on for ever. They now begin when the call is placed.

- **`device.connect()` ends its call when a handler empties the device meanwhile.** Where the call it replaces has a `disconnect` handler that accepts another call or calls `device.disconnectAll()`, the outgoing call was left up. It now ends too, as in `@twilio/voice-sdk`.

- **A quality warning comes before the sample it was computed from.** `warning` and `warning-cleared` followed the `sample` of the same second; the order is now that of `@twilio/voice-sdk`.

- **Nothing of a device outlives `destroy()`.** An `error` of a custom transport that came afterwards was reported as an uncaught exception, a listener that threw kept the device's logger attached, and a push registration under way kept its timer for ten seconds. A `Device` whose transport refuses its token at construction leaves nothing behind either.

- **The `Logger` takes any value, and writes one line for each message.** A value that was not a string threw a `TypeError`, and a line break in a message began a line that looked like another message.

- **Direct calls carry the caller's display name.** The existing optional `CallingName` connect parameter now sets the SIP From display name on a direct client-to-client call, using the same control-character, quote, backslash, whitespace and 64-character limits as the Voice Application. Blank or one-character names fall back to the extension. The callee still expands at the account domain, the caller retains its provisioned extension as the SIP user, application-call behavior is unchanged, and direct camera video continues to work.

- **Call quality samples go to `/v4/EndpointMetrics`, as Twilio's Voice SDK sends them.** The `quality-metrics-samples` batch went to `/v4/EndpointEvents`, which takes one event object and answers an array with `400`; the VoiceML platform serves `/v4/EndpointMetrics` on the same host since 2026-12-23, and the batch now goes there, while feedback and quality warnings stay on EndpointEvents. A platform that still refuses the samples (one without the route answers `404`) stops getting them for the rest of the device's life, with one warning, and a new endpoint is tried afresh.

- **A held call no longer raises the low-bytes warnings.** A call on hold stops sending and receiving media at its own request, but the quality monitor still saw the silence as a fault and raised `low-bytes-received` (and `low-bytes-sent`), which the phone published to EndpointEvents. The monitor now knows a held call, as it already knew a muted one, and treats the byte-count warnings as expected silence: they clear rather than raise. The phone that is held (the far side) still sees no audio — the platform sends no hold music — which is reported for the record and has no SDK fix without remote-hold detection.

- **`hold()` settles even when the platform stays quiet.** The hold or resume re-INVITE now carries the same 10-second answer deadline as MESSAGE and INFO, so a platform that never answers rejects `hold()` with `SignalingConnectionError` instead of leaving its promise — and the per-call media queue behind it — pending forever. A 491-style glare (the far side's own re-INVITE still holds the dialog slot) now rejects `hold()` with `InvalidStateError` rather than resolving to nothing and hanging the same way.

## [0.8.0] - 2026-12-22

### Added

- **`cancel` says when another device answered.** A call to an identity that is registered on several devices rings them all, and the ones that did not answer have it taken back. The `cancel` event now carries `{ answeredElsewhere }`: `true` when the platform's CANCEL names the reason `SIP;cause=200` ("Call completed elsewhere"), `false` when the caller gave up. An application can keep a call somebody took out of its missed calls. A listener that takes no argument works as before. The type is exported as `CallCancel`.

### Fixed

- **A page that is reloaded no longer leaves its registration behind.** Each start of a device registered under a Contact that sip.js made up, so a reload added a second binding at the registrar, and the first, whose connection was gone, was rung for every call until it expired, up to ten minutes later. A browser tab now keeps its Contact address in its session storage and registers under it again after a reload, which refreshes its one binding. The address is held with a Web Lock while it is in use, so a tab that is duplicated, or opened from another, finds it held and makes its own: two tabs never share one. A page in the back/forward cache holds no lock, and takes its address again when it is shown. Where the runtime has no session storage or no Web Locks, the Contact is made up at each start as before. A device with a push registration is unchanged: its Contact already followed from its push token.

## [0.7.0] - 2026-12-22

### Added

- **Direct calls between clients.** `connect({ params: { To: 'client:alice' }, direct: true })` rings the named client without running the token's TwiML application, so that both sides can send camera video. The access token must grant it with `grants.voice.outgoing.direct: true`, and the platform must support it. Such a call has no TwiML, recording, application callback or CallSid.
- **Twilio routing and runtime compatibility.** `Call.outboundConnectionId` exposes the existing stable client-minted connection ID. `Device.Options.edge` accepts Twilio edge names, arrays, `roaming` and unknown runtime values as opaque hints without changing VoiceML account-domain routing or allowing them to prevent a call; explicit `sip.domain` / `sip.server` remain authoritative. `device.edge` and `device.home` expose authenticated platform route metadata when supplied. Opt-in `reportEdgeHint` sends a bounded, sanitized `X-VoiceML-Edge-Hint` on REGISTER/outgoing INVITE for debugging and never affects routing. Per-Device `enumerateDevices`, `getUserMedia`, `MediaStream` and `RTCPeerConnection` overrides now flow through audio, diagnostics, camera and SIP media setup without mutating globals or leaking between devices; ordinary calls retain the original sip.js handler, while constructor overrides use a runtime-adapted SIP.js 0.21.2 handler with the existing ICE recovery behavior. The example token server serves `/api/token` and keeps `/api/voiceml/token` as an alias, and migration examples retain the same endpoint across SDKs. See [docs/twilio-compatibility.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/twilio-compatibility.md).

### Fixed

- **Putting a call on hold, or taking it off, no longer ends the call.** The held direction was applied to the platform's answer as well as to this device's offer, because sip.js runs a re-INVITE's modifiers on both. A `recvonly` answer to a hold was rewritten to `sendonly`, which the browser refuses, and sip.js then sent BYE with `488 Bad Media Description`. Only the offer is rewritten now; the answer is applied as the platform sent it.

## [0.6.0] - 2026-12-21

### Added

- **Text messages: `device.messages`.** Receives and sends the texts of the device's own address: SMS that reach its extension, and messages between extensions. `setHandler()` takes each text, and the platform is told it was taken only once the handler has finished; one that fails, or takes longer than 4 seconds, stays with the platform and is delivered again later. `send()` resolves when the platform took a text, which is sent, not delivered: `delivered`, `read` and `failed` come from the recipient by the `receipt` event. `markRead()` tells the sender that a text was read. Without a handler texts are refused, as in 0.5.0. A custom transport opts in with `Transport.texting`. See [docs/messaging.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/messaging.md).

### Fixed

- The 0.5.0 note on text messages said the sender of a discarded text was told it had been delivered. It was told the text had been sent; delivery is only ever told by a receipt.

## [0.5.0] - 2026-12-21

### Fixed

- **Text messages outside a call are no longer confirmed and discarded.** A SIP `MESSAGE` that arrived for a registered device outside any call was answered 200 although the SDK does nothing with it, so the sender was told it had been delivered. It is now refused with 480, which leaves it to the recipient's other devices. Messages inside a call (`messageReceived`) are unchanged.
- The browser quickstart now serializes token renewal, reports an endpoint failure without replacing the current token, and ignores a refresh that resolves after sign-out. Overlapping expiry notices share one fetch and one update.

### Changed

- Public documentation now describes the VoiceML calling, token, and signaling surfaces directly.

### Added

- **Headsets, audio device selection and diagnostics.** `device.audio` adds `capabilities` with explicit `'supported'` / `'unsupported'` flags for microphone capture, display capture detection, device listing and change events, `setSinkId` output selection, output playback, Web Audio input volume, permission queries, Media Session hardware controls and microphone activity; Bluetooth headset call-button control reports unsupported because browsers expose no API for it. `listDevices()` returns human-readable labels and the selected devices without device or group identifiers, and diagnostics reports contain no identifiers. `checkMicrophonePermission()` reads permission state without prompting; `requestMicrophonePermission()` asks from a gesture and maps refusals to 31401/31402 with recovery guidance. `testMicrophone()` measures the held or temporary microphone with the call volume meter and reports levels and signal detection; `testOutput()` plays a built-in tone through the selected speaker, or the default output, reporting unsupported instead of playing on the wrong device when output selection is unavailable. `runDiagnostics()` combines capabilities, permission, device labels, mute state and optional self-tests into one report. `hardwareControls.setHandlers()` opts into Media Session mute and hang-up controls when the browser accepts them, and `call.mute()` now keeps `device.audio.muted` and the system microphone activity indicator in sync; a hardware mute request can drive `call.mute()` without emulated key events. Selected-device unplug, OS default switching and fallback already work and are covered with the new diagnostics and hardware tests. See [docs/headsets.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/headsets.md).
- **Additive multi-call controls and media handoff.** `device.capabilities` reports which controls the transport supports, with a reason for each unsupported one; `device.activeCalls`, `device.heldCalls` and `device.waitingCalls` list calls by state. `device.connectAdditional()` places a second or further call after holding the active one; `device.answerWaiting()` answers a pending incoming call while holding the active one; `device.swapCall()` swaps between open calls; `device.consult()` and `device.cancelConsult()` hold, consult and cancel; `device.handoffMedia()` moves the device's audio between calls; and `device.handoffCall()` hands an open call to another `Device` with its reconnect token. Each returns `{ status: 'ok', value? }` or `{ status: 'unsupported', reason }`, and unsupported controls change nothing. `device.completeConsultTransfer()` and `device.startThreeWay()` report `unsupported` because the platform signalling available to the browser has no transfer operation and no conference mixing; existing single-call `connect()` and `accept()` behaviour is unchanged. Holding or handing off a call now also disables its local audio tracks and pauses its remote playback on every output, isolating it until resumed. Custom transports opt in with `Transport.capabilities` and `TransportCall.isolateAudio`. See [docs/multi-call.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/multi-call.md).
- **Camera video and capability-detected meeting media.** Calls still start audio-only, but `device.meeting.startVideo(call)` can now add the selected/default camera to an open SIP call with a re-INVITE, and `stopVideo(call)` removes and stops SDK-owned video without replacing call audio. Remote video is available in `call.getRemoteStream()`. Starting video is idempotent and reports `supported`, `unsupported`, `denied` or `failed`; permission, capture, local-offer and SIP refusal paths stop every acquired track and preserve the established audio call. Call/device teardown and late capture resolution release active and pending camera tracks, and hold/video changes share one renegotiation queue. Custom transports opt in with `Transport.capabilities.video` and `TransportCall.startVideo(track)` / `stopVideo(track)`. Camera selection retains its complete probe-track cleanup; screen sharing and meeting handoff remain explicitly unsupported. Rendering, ownership, recovery and deployment-interoperability guidance are in [docs/meeting-media.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/meeting-media.md).
- Simulated lifecycle regressions for popup refocus and browser wake events, token replacement while a page is cached, microphone removal during an active call, destruction during an offline call, and final reconciliation of ringing and pending calls after signalling loss.

## [0.4.2] - 2026-12-20

### Fixed

- **`call.hold()` now always reaches the platform.** The hold offer rewrote only the direction attributes a media section already carried. A browser may leave the direction out (RFC 4566 reads an absent one as `sendrecv`), and such an offer went out unchanged: the promise resolved and `isOnHold()` reported a hold that the platform never learned of, so the far side kept hearing the agent. Every media section of a hold or resume offer now states `a=sendonly` or `a=sendrecv`, adding the line where it was missing.

### Removed

- The internal live-media test scripts and their section of `docs/sip-transport.md`. They were never part of the published package.

## [0.4.1] - 2026-12-19

### Added

- **`call.hold(onHold?)` and `call.isOnHold()`**, a VoiceML extension: an open call can be put on hold, which offers `sendonly` media in a re-INVITE — the audio this device sends stops, and the far side may hear what the platform plays for a held call — and taken off with `sendrecv` again. The promise resolves once the platform accepted the change and rejects when it refused it or the call cannot be held; a hold that is already in force, or already off, resolves without touching the wire. The held direction also survives the offers that follow: a recovery re-INVITE or an ICE restart does not bring the held audio back on its own.

- Browser bundles with sip.js inside, for a `<script>` tag or a CDN: `dist/browser/voiceml-rtc.min.js` (an IIFE that sets the global `VoiceML`) and `dist/browser/voiceml-rtc.esm.min.js` (an ES module, also the `./browser` export), each with a source map and the licence notices of the SDK and of sip.js. The `unpkg` and `jsdelivr` fields name the IIFE. The package entry is unchanged and still takes `sip.js` as a peer dependency. See [docs/browser-bundle.md](https://github.com/voicetel/voiceml-rtc-sdk/blob/main/docs/browser-bundle.md).

## [0.4.0] - 2026-12-19

The type declarations are compatible with 0.3.0, but seven behaviours an application can see have changed: they are in bold below, and [Moving from 0.3.0](#moving-from-030) says what to check.

### Changed

- The package is published to npm as `@voicetel.com/voiceml-rtc`, in the same scope as the VoiceML Node SDK, `@voicetel.com/voiceml`; it was `@voicetel/voiceml-rtc-sdk`, installed from GitHub. `Device.packageName` reports the new name. The repository stays at `github.com/voicetel/voiceml-rtc-sdk`.
- The licence is the MIT License with the Commons Clause restriction, the same as the other VoiceML SDKs, where it was the plain MIT License. `package.json` declares it as `SEE LICENSE IN LICENSE`.
- **`messageSent` carries exactly what was given to `call.sendMessage()`**: `{ content, contentType, messageType, voiceEventSid }` and nothing else. **A `contentType` that was left out is `undefined` in the event**, where it was `application/json`; that default is now applied on the wire alone, in the body of the SIP `MESSAGE`. The 0.2.0 note that `contentType` "defaults to `application/json`" holds for the message sent, no longer for the event.
- **`call.sendMessage()` no longer checks `contentType`**: a malformed or non-JSON media type is sent and returns a SID, where it threw. The type travels inside the JSON body of the SIP `MESSAGE`, never in a header.
- **A `PreflightTest` listener that throws stops the listeners after it, and its exception propagates**: out of `stop()` when `stop()` ended the test, and as an uncaught exception where the network or a timer ended it. Before, the other listeners still ran and the exception was reported apart. The test's status, timers and fake microphone are settled before the event, and the echo timer is armed before `connected`.
- **`device.updateOptions({ fileInputStream })` takes effect.** It was accepted and ignored. The calls in progress change over to clones of the new stream, all of them or none, and later calls start from it; `device.audio` is not told of it. **It throws `NotSupportedError` for a transport without `useInputStream`, and `InvalidArgumentError` for a value that is not a stream** (a `MediaStream`, or an object with `getAudioTracks()` and `clone()`; a plain `{}` is refused), both before any option changes. A call that cannot change over leaves the input as it was, and the device raises `error` — 53405 `MediaConnectionFailed` unless the failure has a code of its own.
- **A local audio processor opens the microphone with the first call.** `device.audio.addProcessor()` with nothing chosen and no call acquires nothing, and `unsetInputDevice()` releases the chosen microphone without opening the default one again, with a processor set or not. The next call opens the default microphone through the processor, so a processor added before `connect()` or `accept()` still processes the call, and that microphone is released, and its processed stream destroyed, once the device has no call left. Added during a call with nothing chosen, a processor acquires the default microphone, which becomes the selection, as before. The microphone permission prompt now comes with the first call instead of with `addProcessor()`.
- **The default codec order is PCMU first, then Opus.** `codecPreferences` defaults to `['pcmu', 'opus']`, and the browser's remaining codecs follow in its own order, where the default was Opus, PCMU, PCMA and G.729 first. Opus-first stays available as `codecPreferences: ['opus', 'pcmu']`, with its in-band error correction.
- **`sendDigits()` and `sendMessage()` work while a call rings.** Both used to raise 53000 `SignalingConnectionError` until the call was answered. Now `sendDigits()` returns void and `sendMessage()` returns its voice event SID at once; the digits and the message are kept and sent — the message with its `messageSent` — once the call opens, and a call that never opens drops them without an error.
- `tokenWillExpire` is raised for the token in use alone: a token that was replaced no longer raises a notice of its own.

### Fixed

- A final `3xx` redirect is a refusal everywhere, and no longer leaves a request pending: `unregister()` rejects with the mapped error; an in-dialog `MESSAGE`, and the SIP `INFO` fallback of `sendDigits()`, report it at once instead of after the ten-second unanswered-request deadline; and a call whose recovery re-INVITE or ICE-restart re-INVITE is redirected ends, instead of being left reconnecting.
- A `register()` started while an `unregister()` is finishing — from inside the first `unregistered` event included — is kept: the old unregister's completion no longer marks the newer registration `unregistered`, nor removes one that is still being set up.
- A `register()` whose completion arrives after a newer `register()` or `unregister()` has started leaves the state and the `error` event to the newer one: it no longer reports `registered` while the newer `REGISTER` is still out, nor sets the newer one back to `unregistered` or raises its own error during it. Its promise still settles.
- A device that stays `registered` after a refused `unregister()` refreshes its registration before the binding the registrar granted expires. The refresh counted from the lifetime the `REGISTER` asked for, so a registrar that granted 60 seconds of a requested 600 left the device unreachable for most of each interval.
- The audio processors of `device.audio` are safe against late results:
  - A processed stream is kept with the processor that made it. One whose creation is still running when its processor is removed or replaced, or `device.audio` destroyed, is torn down through that processor, and the calls get the raw stream, where before it was stored where no cleanup could reach it.
  - A remote processor's result that arrives after it was removed or replaced, or after its call ended, no longer replaces the stream the call plays.
  - Each call owns its processed remote stream: a newer processing of the same call destroys the older one, and a call's is destroyed when that call ends, and no longer only when the processor is removed. `device.audio.retainRemoteStreams()`, which `Device` calls, does it.
  - A local processor added before the microphones are known — straight after `new Device()`, or before permission is given — acquires through the processor once one is listed, and no longer leaves the calls on raw audio.
  - A microphone in use that is taken out releases the processed stream with the raw one: `inputStream` reports nothing, its tracks stop and the volume measurement ends. With no other microphone, a local processor in force acquires through the next one that is plugged in.
  - A processed local stream that lands after the call it was made for has taken its input, or given it up, is destroyed through its processor, and no longer left running with no consumer.
  - A microphone change or `setAudioConstraints()` that fails, or that the transport refuses, leaves the processed stream the calls are sending. It was destroyed before the new microphone opened, so the calls went silent, `localProcessedStream` became `null` and `inputStream` reported the raw microphone.
  - A processor that returns its input stream as its result no longer has that stream's tracks stopped when its result is torn down: the microphone in use, or a call's remote audio, keeps playing.
  - Adding a local processor before the devices are known waits at most five seconds for a reading still running. A reading that never settled, seen on some embedded WebViews, held `addProcessor()` and every later `setInputDevice()` and `setAudioConstraints()` for good.
  - A remote processor set before the call, or a speaker added while its processing runs, plays the processed stream on every output: an extra speaker no longer plays the raw stream for the whole call.
  - Removing a remote processor and adding another plays the raw stream at once and while the new one works, and the raw stream when the new one fails: the outputs are no longer left on the removed processor's stopped stream, silent for the rest of the call.
  - A remote processor added once a call has ended processes nothing for it.
- A codec restriction (`sip.codecs`) whose codecs the browser does not offer leaves the offer as the browser made it. Before, the audio line was left with comfort noise and `telephone-event` alone, an offer no peer can play.
- The reconnect credential in the `X-VoiceML-Reconnect` header of a takeover INVITE, and of the replies that carry a new one, is taken out of every logged line, as `Authorization` is. At `trace` it was logged verbatim.
- The registration lifetime the registrar granted is read from this device's own `Contact`, matched as sip.js matches it, and no longer from the first one listed, which can belong to another device of the same user. A `Contact` granted `expires=0` is no grant, `x-expires=` no longer counts, and a kept registration waits at least a second before refreshing.
- Input changes are made in the order they were asked for: `device.audio.setInputDevice()` and `updateOptions({ fileInputStream })` overlapping no longer leave the calls on whichever finished last, and a failed change goes back to the input the change before it left, no longer to a microphone nobody chose. A `fileInputStream` keeps the constraints of `setAudioConstraints()` for a microphone opened later.
- A codec restriction that names `cn` or `telephone-event` along with codecs the browser does not offer also leaves the offer as the browser made it.
- `Authorization`, `Proxy-Authorization`, `X-VoiceML-Bridge-Token` and `X-VoiceML-Reconnect` headers written with whitespace before the colon, or with a value folded onto the following lines, are taken out of the log too.

### Added

- Declared minimum runtimes: Chrome and Edge 103, Firefox 100, Safari 16.0, iOS and iPadOS 16.0 (Safari and WKWebView, Capacitor included), Android System WebView 103 and Electron 20, with the features behind each in `docs/runtime-support.md`. The package is ES2022 with no polyfills, and CI checks the syntax and the built-ins of `dist/esm`, `dist/cjs` and `sip.js` against these versions.
- Release gates: `npm publish` runs the local gate (lint, type check, unit tests, build and the export checks) first; `docs/release.md` is the checklist that ties the publish to the commit released.
- `CHANGELOG.md` is shipped in the package.

### Moving from 0.3.0

- Install `@voicetel.com/voiceml-rtc` from npm and change the imports from `@voicetel/voiceml-rtc-sdk` to it. The API is the same under either name.
- Code that reads `contentType` from `messageSent` has to treat `undefined` as `application/json`.
- Code that relied on `sendMessage()` throwing for a bad `contentType` has to check the type itself.
- A `PreflightTest` listener should not throw: an exception now stops the listeners after it and comes out of `stop()`, or is uncaught.
- Code that passed `fileInputStream` to `updateOptions()` and expected nothing to happen now changes the input of the calls in progress. With a custom `Transport` that has no `useInputStream`, the call throws `NotSupportedError`.
- Code that added a local processor to prompt for the microphone, or to keep it open between calls, has to call `setInputDevice()` for that: `addProcessor()` and `unsetInputDevice()` no longer open it.
- Code that assumed the first codec is Opus has to re-read what it negotiated: the default offer is PCMU first, and `call.codec` says what the call actually uses. Pass `codecPreferences: ['opus', 'pcmu']` for the old order.
- Code that sent digits or messages before `accept` and handled the 53000 error no longer gets one: they are kept and sent once the call opens. Code that relied on them being dropped should wait for `accept` instead.

## [0.3.0] - 2026-12-18

### Added

- `device.audio` has audio processors: `addProcessor()` and `removeProcessor()` take an `AudioProcessor` — its `createProcessedStream()` and `destroyProcessedStream()` — and run the microphone's audio through it before it is sent, or, with `isRemote`, a caller's before it is played, one of each at a time. The errors, the accessors `inputStream`, `localProcessedStream`, `remoteProcessedStream` and the deprecated `processedStream`, and the volume measurement that follows the processed stream, work as documented. A processor added while nothing is chosen acquires the default microphone at once.
- The default call-quality events now go to the platform's EndpointEvents endpoint: the per-second samples in batches of ten (`quality-metrics-samples`/`metrics-sample`, field-mapped to the EndpointEvents schema and merged with the call's identity, the remainder at the end of the media), the network and audio quality warnings and their clearings with the documented groups, names, levels and payload (`{ data: { threshold, value | values } }` — a constant output level at `INFO`, never a Call event, and no constant input on a muted call), and the lost ICE connectivity with the documented message shape.

### Changed

- A bare `call.reject()` answers `600 Busy Everywhere` instead of `486 Busy Here`. The platform relays a `6xx` at once — a caller is told of the decline immediately, even while another registration of the same identity still has the call ringing — where a `486` is held until every branch of the forked call has finished. The explicit `statusCode` options (`486`, `603`, `503`) are unchanged; an explicit `486` keeps the fork wait. The caller side still reports a `client:` rejection after ringing on the call alone (`31000 UnknownError`), with the SIP error on `originalError`.
- The preflight test has the accessors: `status`, `startTime`, `endTime`, `callSid`, `latestSample` and `report`. **`testStatus`, `currentStatus` and `startedAt` of v0.3.0-rc.1 are gone.** Its `warning` event carries one object with `name`, `description` and `rtcWarning`, and its report has the documented shape: what was not measured is left out and no longer `null`, `false` or zero, a relay on either side counts for `isTurnRequired`, and `networkTiming.signaling` runs from the call being placed to its answer.
- An attempt to open the connection that fails raises two errors, 31000 and then 31005. It raised 31005 alone.
- Eleven error codes that were missing now exist here: `20151 AuthenticationFailed`, `31107 ReconnectParameterInvalid`, `31210 CallMessageEventTypeInvalid`, `31212 PayloadSizeExceeded`, `31400 BadRequest`, `31404 NotFound`, `31480 TemporarilyUnavailable`, `31486 BusyHere`, `31603 Decline`, `53400 ClientLocalDescFailed` and `53402 ClientRemoteDescFailed`. A refusal **of a call** the platform answers without the platform's error header is mapped to the precise code, so a caller now receives `31404 NotFound`, `31486 BusyHere`, `31603 Decline` or `31480 TemporarilyUnavailable` where it received `31002 ConnectionDeclined` or `53000 SignalingConnectionError` when the platform answered `404`, `486`, `603` or `503`.
- A refused `register()` or `unregister()` reports `SignalingConnectionError` (53000), and never a call-destination code, when the registrar answers `404`, `410`, `480`, `486`, `600`, `603` or `503`; the message still names the SIP status. A registration has no callee, so the precise destination codes are the call path's alone. The registration-scoped faults keep their precise codes: `31201 Authorization`, `31204`/`31205` for the token, `31206 RateExceeded` and `31003 ConnectionTimeout`.
- The 31005 of a signaling socket that could not be opened, or that closed, carries the wording "A connection error occurred during the call". It carried the sentence of sip.js, which names the socket and its close code. That sentence is still on `originalError`.
- A token that grants no identity is 20101, and no longer 31105.
- A signaling socket that is accepted and never speaks is given up after 5 seconds and tried again without an error. It raised 31000 and 31005 for each such socket. One the network fails still raises both.
- `warning-cleared` for a quality warning now carries `null` as its second argument, and `warning` and `warning-cleared` for `ice-connectivity-lost` carry the name alone — no second argument that is `undefined`. The argument lists of the two events are fixed, event for event.
- `Device.SoundName` has `DtmfH`, for `#`, and no longer `DtmfP` and `DtmfW`. `Device.audioContext` is the context the digits are played with, and no longer always undefined.
- `register()` and `unregister()` reject their promise when the platform refuses them. The `error` event still announces the failure first, and the device state is the same as before.
- `connect()` awaits initial input, signalling and INVITE setup. An early failure rejects without exposing a Call; a second connect cannot start meanwhile. Once the Call is returned, later progress and failures still use its events, including responses that arrive immediately after the INVITE.
- `Device`, `Call` and `device.audio` treat exceptions the documented way. One that a listener throws stops the listeners after it and reaches the method that raised the event, such as `mute()` or `disconnect()`; one that the network led to is uncaught. **An `error` of a `Device` that nobody listens for is thrown.** The SDK still completes its change of state: a call is released and a device is destroyed whatever a listener throws.
- An error of a call is raised on the `Call` alone, and no longer on the `Device` as well. The exception is a refused token, which the `Device` raises with the call.
- A call whose media failed raises `disconnect` before `error`, for every failure of `accept()` and for a connection that is lost for good (53405). One that the far side ended with an error still raises `error` first.
- A page that goes into the browser's back/forward cache with no call closes its connection and is `unregistered`, and registers again when it is shown. Before, the connection was left to fail, with an `error` (31005) when the page came back. A page with a call that rings is now ended like one with a call in progress.
- `tokenWillExpire` is counted from the first connection, which `register()` or `connect()` opens, and no longer from `new Device()`. It is given again when the connection is restored in the last seconds of a token, or when the same token is given once more. A new `tokenRefreshMs` from `updateOptions()` counts from the next connection or token.
- `updateToken()` with a token that cannot be read raises its `error` after the method has returned, and not from inside it.
- `codecPreferences` puts codecs first and no longer leaves the others out: a call offers every codec the browser has, with Opus first and in-band FEC as before. To offer some codecs alone, name them with the new `sip.codecs`. **`codecPreferences: ['pcmu']` no longer rules Opus out; `sip: { codecs: ['pcmu'] }` does.**
- An access token that cannot be read is raised as 20101 and no longer as 31204, and one the platform calls expired is always raised as 20104 and no longer sometimes as 31205. **Code that checks for `ErrorCode.AccessTokenExpired` or `ErrorCode.AccessTokenInvalid` has to check for `AccessTokenExpiredVoice` or `AccessTokenInvalidVoice`.**
- The volume is polled from when the remote media arrives, a call's early media included, and no longer from when the call opens. The samples still start when it opens.
- The five seconds before the first warning count from the making of the call, so a call that rang for long has its warnings ready at the answer.
- The ICE failure and restart handling: both of the browser's media state inputs (`connectionState` and `iceConnectionState`) feed one deduplicated path; a disconnected ICE connectivity restarts only with the low-bytes evidence that the media has stopped, and no longer after a blanket three seconds; a failed ICE gathering — the 15 seconds' timeout or no candidate — ends an ICE cycle the way a failure does; and in a browser that cannot show an ICE restart finish, every one but Chrome/Chromium, headless Chrome and Electron, a failure is final and ends the call with `ConnectionTimeout` (31003).
- The media reconnection retries with a staged backoff until the budget of 30 seconds, counted from the first `reconnecting`, runs out; the call then ends with `ConnectionTimeout` (31003) and no longer with `MediaConnectionFailed` (53405) after a single 10-second deadline.
- The `reconnected` event waits for the signalling as well as the media, and a socket reconnection no longer restarts ICE, which has a recovery of its own.
- A call whose signalling connection is lost is `reconnecting` at once, with `reconnecting` (`SignalingConnectionDisconnected`, 53001). It stayed `open` before. The event comes again for each attempt to reopen the connection that fails, and when the media is lost as well. On the new connection the platform is asked for the call with an ordinary re-INVITE, and `reconnected` follows its answer; `481` and `408` end the call. During `reconnected` the status is still `reconnecting`.
- A plain ICE disconnection no longer puts the call in `reconnecting`: the call stays `open` with only the `ice-connectivity-lost` warning, and `reconnecting` comes only with the actual beginning of a restart — the low-bytes evidence, an ICE failure or a gathering failure. A disconnection that never became a reconnection clears its warning when the media is connected again.
- A failure of the initial microphone acquisition itself is mapped: a permission denial — by name, or by the legacy code 31208 — to `MicrophonePermissionDenied` (31401), and **every** other rejection to `MicrophoneAcquisitionFailed` (31402), with the browser's error kept as `originalError`. Before, an error whose name the SDK did not know fell through to the generic transport or media mapping (53000/53405). A failure of the offer, the connection, the playback or a device switch keeps its own mapping, and a failure that arrives after the call has closed is still ignored.
- A signalling connection that is lost is found out and restored:
  - A dead connection is found within 15 seconds of the last message, and no longer within 40. The platform is asked after 10 seconds of silence, so an idle device sends three times as many `OPTIONS` as before. `sip.keepAliveIntervalMs` sets the interval.
  - The first retry comes after 0.1 seconds and no longer after 1, and the longest wait is 20 seconds and no longer 30. `sip.reconnectMinMs` and `sip.reconnectMaxMs` set both.
  - `error` (31005) comes before `unregistered`, and is raised only for a connection that broke, and not for one that the platform closed in good order or on which it fell silent.
  - A registration that is restored goes through `registering` before `registered`.
  - A connection that cannot be opened is 31005, and no longer 53000.
- `register()` and `connect()` wait for a connection that cannot be opened, and go on once the network is back. Each attempt raises `error` (31005) meanwhile. Before, they rejected after the first attempt. What the platform refuses still rejects them.
- A constant *output* level is no longer warned about publicly; only `constant-audio-input-level` is raised.
- The `warning` and `warning-cleared` names on `Call` are the bare public names — `high-rtt`, `low-mos`, `constant-audio-input-level` and the rest — and no longer the composite `network-quality-*` and `audio-level-*` forms. The group prefix names only the published event. Code that switches on a warning name has to drop the prefix.
- `device.audio.setInputDevice()` acquires the chosen microphone at once — with no call at all — and retains its stream across calls: every call is given a clone of it, so ending a call never closes the chosen microphone. Before, the selection was stored as constraints and acquired per call. A call that starts while a selection is in flight waits for it and starts from the stream it holds. `setAudioConstraints()` and `unsetAudioConstraints()` reacquire the chosen microphone the same way.
- `device.audio.unsetInputDevice()` while the device is busy — a call that is still connecting included — rejects with `InvalidStateError` ("Cannot unset input device while a call is in progress."). With nothing chosen it is a no-op, and while idle it releases the retained stream.
- A device change now recovers the capture: a chosen microphone that is taken out is replaced by the default device or the first one there is, acquired at once; and while `default` is in use — chosen, or captured by a call while nothing is chosen — it is reacquired after a device change, so a stale track never outlives the device behind it.
- `device.audio.speakerDevices` is the whole collection rather than a `get()`/`set()` pair, and its exported type is `OutputDeviceCollection`; `OutputDevices` is removed. A set of several devices routes all of them, where before one speaker played at a time, and a set in force no longer changes when one of them cannot be had. **An empty collection no longer means the browser's default until one is set**: it takes the default device or the first one there is on the first reading, so `get()` is not empty where a speaker exists, and calls are routed with an explicit `setSinkId` from the start.

### Added

- The `Device` option `dscp`, on by default: the audio of every call is marked high priority on the network — `priority` high on the sender's parameters and on every encoding of them, which is how Chrome turns it into the DSCP marking of the media packets. `updateOptions({ dscp })` changes it for the calls from now on; a sender without the parameters API is left alone. The `dscp` field of the feedback payload of `postFeedback` reports the setting in force. Also an option of `sip` (`SipTransportOptions.dscp`).
- The package root exports the `Logger` class as a runtime value. Its static side is the SDK's shared logger: `setLevel`/`setDefaultLevel` by name or by number, `getLevel`, `enableAll`, `disableAll`, `levels`, and `trace`/`debug`/`info`/`warn`/`error`, written under the `[VoiceML]` prefix with the usual redaction. A `Device` given no `logLevel` follows the shared level until the device is given one of its own; an explicit `logLevel` stays per device. Unlike loglevel, the level is not persisted.
- The `Device` option `fileInputStream`: a stream that is the audio input of every call in place of the microphone, so no permission is asked for. Each call takes a clone of it, as it does of a microphone chosen with `setInputDevice`.
- **The SDK plays sounds, and they are on from the beginning:** a ringtone for an incoming call, a sound when a placed call is connected and when a call ends, and a tone for each digit sent. `device.audio.incoming()`, `outgoing()` and `disconnect()` turn them off, and the `sounds` option replaces them. **An application that plays sounds of its own, or runs on Android or iOS where the system rings, has to turn the ringtone off.**
- `call.accept()` and `device.connect()` take `rtcConfiguration` and `rtcConstraints` for the media of that call alone. Of the constraints `audio` counts, and it takes the place of `device.audio.setAudioConstraints()`; a microphone chosen with `setInputDevice()` is used as it is. A configuration the browser refuses fails the call with `UnknownError` (31000). A `Transport` is given them as an optional argument of `connect()` and of a call's `accept()`.
- `call.connectToken` and `device.connect({ connectToken })`: a device takes over a call of the same identity with the token of that call. A token that cannot be read, or that names no call, rejects before anything is sent. `connectToken` is undefined where the platform gave the call no credential. A takeover that the platform refuses raises the error naming the reason: `ReconnectAttempt` (31209) for another identity's token, `UnknownError` (31000) for one that was used before, and for a call that has ended `UnknownError` in the first eight seconds and `SignalingConnectionClosed` (31005) after them.
- `new Device(token)` needs no domain: it follows from the account the token names. `sip.domain` sets another one.
- `device.audio.inputStream`: the stream the chosen microphone holds, or `null` where none is chosen.
- The call's `warning` raises `ice-connectivity-lost` when its ICE connection is lost, without data, and `warning-cleared` follows when the media recovers.
- The call's samples carry `localAddress` and `remoteAddress`, the addresses of the ICE pair in use, where the browser reports them.
- `maxCallSignalingTimeoutMs`, on the `Device` or in `sip`: for how long a call has its lost connection retried at least once a second.
- A refused registration with a `Retry-After` is tried again after that time.
- `maxAverageBitrate`, on the `Device` or in `sip`: the average bitrate of Opus to ask the other side for at most.
- `device.audio.speakerDevices` and `device.audio.ringtoneDevices` are the collections, member for member: a transactional `set()` of one device or several, whose failure leaves the set in force; `delete()` with the default-device fallback; `test()` playing a tone on every device in use, a built-in one where no URL is given, so testing a speaker needs no network; and a `get()` of the set itself. A collection left empty takes the default device or the first one there is, on the first reading as well as after a loss, and a speaker taken out is reported in `deviceChange`. A call plays the first device of the set on the element it has and each of the rest on an element of its own, reported by its `audio` event and closed as the call ends.
- `device.audio.inputVolume`: while a listener for it exists and a microphone is held, the level of its stream, frame by frame; `device.audio.isVolumeSupported` says whether the browser can measure it.
- A custom `Transport` may carry `useOutputs(deviceIds)`: playing on several devices at once, every call changing over or none. One that has only `useOutput` plays on one device at a time, and a set of several is refused with `NotSupportedError`.
- `call.postFeedback(score, issue)` publishes EndpointEvents feedback, including after the call ends. The platform's events URL is learned from authenticated SIP setup metadata; the bounded outbox preserves order, retries transient failures, uses refreshed tokens and is cleared on identity change. Invalid feedback throws synchronously, and publication failures never reject the returned Promise.
- `call.reject({ statusCode })`, a VoiceML addition: a decline can be answered with `486 Busy Here`, `603 Declined` or `503 Service Unavailable` instead of the `600 Busy Everywhere` that a bare `reject()` sends — the response the platform reports when a client declines. The status is chosen once and kept even when the response is queued for a lost connection; anything else throws `InvalidArgumentError`.
- `device.audio.digits(enable)` turns the per-digit tones of `sendDigits()` off and on, a VoiceML addition. The DTMF on the wire is not affected, and a digit tone behind a `w` pause is skipped when the toggle is turned off meanwhile. The tones stay on by default, with or without media devices.

### Fixed

- A woken application whose push comes while its registration is under way is rung: the claim in it is redeemed by another registration.
- A push registration that takes more than ten seconds, as behind a permission prompt, is used once it is there.
- A device that stays `registered` after a refused `unregister()` has its registration refreshed, and restored when the connection is lost.
- `unregister()` settles when the connection is lost, and no longer 32 seconds later.
- A registrar that asks to be left alone with `Retry-After` no longer holds back the connection of a call.
- An ICE restart that is tried again waits for a connection that was lost meanwhile. It ended the call.
- `destroy()` closes the connections kept for a former identity, and sends no registration behind a refresh that is under way.
- The preflight report has `networkTiming.peerConnection` and `networkTiming.dtls`. Before, both were always missing in Chromium and Firefox: the peer connection was timed from a change to `new`, the state a connection begins in and no event announces, and the DTLS timing was computed and then dropped. The peer connection is now timed from `connecting` to `connected`, and the DTLS from the ICE being through to the connection being up. A stage that was over before the test watched is left out, not made up.
- The preflight report keeps the ICE candidates and the selected pair of the open call when the call ends on this side. Before, in Chromium, the statistics were read again after the connection was closed, which answers nothing there, and the report had no candidates and `isTurnRequired: false`, over a relay too. They are read from the first sample, and no longer at the answer, where no pair is chosen yet; a later reading never replaces a richer one.
- `Device.runPreflight({ fakeMicInput })` no longer opens the microphone. Before, the call was placed with the ordinary input, the user was asked for the microphone, and a looped file fetched over the network replaced it after the answer. The tone is now made by the SDK, as its sounds are; it is the input of the call from the start, through `fileInputStream`; the sounds of the device are off while it is in use; and the tone's context is closed however the test ends, where before one was left running after every test. A browser without an `AudioContext` now fails the test with `NotSupportedError`, where before the call went ahead on its own microphone.
- In Chromium, one lost connection of the media raises `ice-connectivity-lost` once, and no longer twice with a clearing in between, and one recovery raises `reconnected` once.
- In Safari, on a page the user has not clicked yet, a call no longer raises an `error` (53405) over the speaker: the choice of one is tried again on the next click or key, and the default one plays meanwhile.
- `Device.runPreflight()` goes on when the platform closes its connection in good order during the call. Before, it raised `completed` at once and left the call and the microphone open. Its device is also destroyed when the registration fails; it could connect again and place a call.
- `Device.runPreflight()` fails when its call cannot be placed, with the reason: 31401 for a microphone that was refused. Before, the test stayed in `connecting` for good.
- `updateToken()` for another identity waits for a call that is still ringing, as it does for one that is answered. Before, such a call could be neither answered nor cancelled.
- `Device.runPreflight()` ends when the signaling socket cannot be opened. Before, with no network or with a port that cannot be opened, the test stayed in `connecting` for good: a device destroyed from inside the handler of its own error left its registration unsettled, and the test waited for that. The test also raises `ConnectionError` with 53000, and no longer 31005, at the signaling timeout; `CallCancelledError` (31008) says `Unable to answer because the call has ended`, and no longer a note of ours; and a token that is not a string fails the test on a later tick with `InvalidArgumentError` instead of being thrown, so that the consumer can capture the event.
- `register()` settles when a listener destroys the device from inside the handler of the error of a socket that could not be opened. Before, its promise never did; now it resolves, as it does when the device is destroyed at any other time.
- A stale extra-output addition whose sink could not be chosen no longer invalidates a newer addition of the same device that is still in flight: the failure of the replaced addition is dropped with its element, and the newer one goes on to play. Before, the stale failure's cleanup removed the device's record and silently abandoned the healthy newer element — a speaker change could resolve successfully and show the device in use while nothing played on it.
- An ended call no longer keeps its unanswered-request deadlines: a disconnect, a release and the call's own closing cancel the ten-second deadlines watching the initial INVITE and the in-dialog requests, and the glare-recovery timer. Before, a call ended while its signalling was down — its termination queued, never sent — could fire its deadline up to ten seconds later and make the device send the platform one liveness question (`OPTIONS`) for a call that was gone.
- A page restored from the back/forward cache whose old connection takes over a second to close — a network path that died while the page was cached reports the close only after the browser's own TCP timeout, minutes on — no longer starves the new registration and no longer raises 31005 on every retry: the wait runs out and the replacement socket opens, aborting the old close, as it did before the wait was introduced. A rapid second hide during a pending wait cannot strand it either.
- A call whose media failed here for good — the ICE retry budget ran out, or a browser that cannot show a restart finish failed the media — now raises `disconnect` before its `error` (31003). An error the far side sent, a timeout included, is still raised first.
- A speaker change that fails while a call is being accepted during it no longer leaves that call on a device of the refused selection: the rollback now reaches every live call, not only those the change started with, and an element whose sink could not be chosen is paused and detached like one that was abandoned.
- A page restored from the back/forward cache while its old socket was still closing now waits for that intentional close before registering again. A delayed close no longer raises a spurious 31005, repeats the lifecycle or opens duplicate replacements; a socket still opening is still replaced without waiting for it.
- A call that was answered on this device no longer raises `callEndedPush` when the platform tells the devices it woke that the call was answered.
- A push token that changed back quickly could leave its old contact at the registrar, which would ring and wake the phone twice, or leave the phone without one until the next refresh.
- A contact that was replaced and could not be removed at the time is removed with `unregister()`, with `destroy()` and before a token for another identity takes effect, and not only with the next registration.
- A page with a push registration that the browser closed and brought back no longer goes on refreshing that registration for a device that was destroyed.

## [0.2.0] - 2026-12-14

The first version that places and takes calls.

### Added

**Registration and signalling**

- `SipTransport`: SIP on a secure WebSocket and WebRTC, made by `new Device(token, { sip: { domain } })`. The access token is the credential. `sip.server` is found from a `*.vml.voice.tel` domain, and has to be given for any other.
- A signalling connection that drops is opened again with backoff: while the device is registered, during a call whether it is or not, and at once when the browser comes online or the page is shown.
- One that looks open and is dead, as after a sleep or a change of network, is found out within 5 seconds of the page waking and within 40 otherwise (`sip.keepAliveIntervalMs`).
- A registration that is refused or lost is announced and asked for again, unless the token has expired or was denied three times. `updateToken()` resumes it.
- `updateToken()` with a token for another identity unregisters the old address and registers the new one, once the calls in progress are over. A token that cannot be read raises `error` (31204) and changes nothing.
- The platform decides whether a token has expired, so a machine with a wrong clock can register.
- A page that is closed ends its call and gives its registration up.

**Calls**

- Calls in and out with custom parameters, DTMF over RFC 4733 with SIP `INFO` as the fallback, messages both ways, mute, and caller verification.
- Early media: the ringback or the announcement that a carrier sends before the answer is played, and `ringing(true)` announces it.
- A call is kept through a dropped signalling connection, and its media is restored with an ICE restart. One that was ended meanwhile is ended on the platform too, once signalling is back.
- Call quality: `sample` once a second, `volume` twenty times a second, and `warning` / `warning-cleared`, with the measures, thresholds and public names of the platform's event schema (`network-quality-*` and `audio-level-*`).
- The `Call` statics: `Codec`, `MediaFailure`, `IceGatheringFailureReason`, `FeedbackIssue` and `FeedbackScore`.
- `device.audio`: the microphones and speakers there are, and which is used, during a call too. A change applies to every call in progress or to none.
- `register()` and `connect()` go on once the network is back when `sip.js` itself could not be loaded, as in an application whose bundler loads it apart. Before, they hung until the page was loaded again.
- Remote audio that the browser refuses to play raises a `PlaybackError`, which does not end the call, and is tried again on the next click or key.
- `sip.codecPreferences`, `sip.iceServers` and `sip.iceGatheringTimeoutMs`.

**Phones that are woken by push**

- A push adapter (`sip.push`) for apps whose push plugin wakes them for a call, with `incomingPush`, `callEndedPush`, `wakeTimeout`, `handlePushNotification()` and `declinePushCall()` on `Device`.
- One contact at the registrar for each phone, after a restart of the app and after a new push token. It stays when the app is closed, so that a push can find the phone.

**The rest**

- `NotSupportedError`, for a browser without a choice of speaker.
- The `Device` statics: `EventName` and `SoundName`, and the `extension` and `audioContext` getters. The latter is `undefined`: the SDK plays no sounds of its own.
- A log of each step of a registration and a call at `debug`, and of every SIP message at `trace`, without credentials.
- CommonJS type declarations beside the ESM ones, and source maps that carry their source.
- A demo page: `npm run demo`.

### Changed

- Node 20.19 is the lowest version supported for building and for Node-based hosts.
- `sip.js` 0.21.2, exactly, is a peer dependency.
- `InvalidStateError` and `InvalidArgumentError` are plain errors: no `code`, and no prefix on the message.
- An event listener that throws stops neither the other listeners nor the SDK. The exception is reported as uncaught.
- `ringing` is raised once for a call, and once more if early media begins after that.
- A microphone that was refused (31401) or could not be opened (31402) is reported with `error` on the call, after `disconnect`.
- `contentType` of a message is optional, and defaults to `application/json`.
- `call.codec` is the empty string until the codec is known.

### For those who installed from `main` before this version

- The exports that were internals are gone: `TokenDigestAuthentication`, `installTokenAuthentication`, `SipTransportCall`, `SipCallMediaConfig`, `encodeParamHeaders`, `extractCustomParameters`, `createCodecModifier`, `mapSipResponseError`, `PushWakeController`, `parsePushNotification` and the helpers for push contacts.
- Quality warnings have the public names: `network-quality-low-mos`, where it was `low-mos`.
- `call.parameters` of an outgoing call has no `To` and `From`. The target is in `call.customParameters`.
- An outgoing call is always addressed to the client's own domain. A `sip:` address given as `To` still reaches the application in the parameters.
- `sip.domain` has to be a host name, `sip.server` a `wss://` address, and the options that are lengths of time positive numbers: `InvalidArgumentError` otherwise.

## [0.1.0] - 2026-12-13

The foundation, with no transport: `Device` and `Call` with the states, events, methods and error codes, the `Transport` interface they work on, and the package with its ESM, CommonJS and type builds.
