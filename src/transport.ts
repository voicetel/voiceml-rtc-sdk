// The seam between the SDK and the network.
//
// A Device and its Calls hold the public surface and the state rules. A
// Transport is what reaches the platform: it registers the identity of the
// token, places calls, delivers incoming ones, and carries each call's
// media. The SDK is written against this interface and takes a transport
// at construction, so that the rules can be tested without a network and
// so that another transport can be given.
//
// Everything here is what a transport must do. What a transport must not
// do is raise an event the Device did not ask for: a transport call reports
// what happened to the call, and the Call decides what that means.

import type { Emitter } from './emitter.js';
import type { VoiceMLError } from './errors.js';
import type { Logger } from './logger.js';
import type { PushNotification } from './push/types.js';
import type { PushWakeEvents } from './push/wake-controller.js';
import type { AcceptOptions, CallDirection, CallMessage, CallSample, CallerInfo, Codec, FeedbackIssue, FeedbackScoreInput, RejectOptions, WarningData } from './types.js';

/**
 * The events of a transport.
 */
export interface TransportEvents extends Pick<PushWakeEvents, 'incomingPush' | 'callEndedPush' | 'wakeTimeout'> {
  /**
   * The connection to the platform is open, for the first time or again. The
   * notice that the token will expire is counted from here. For a transport
   * that does not raise it, it is counted from the first registration or call.
   */
  connected: () => void;
  /**
   * The identity is being registered again without having been asked for:
   * after a connection that was lost, or with a new token. `registered` or
   * `unregistered` follows.
   */
  registering: () => void;
  /** The identity is registered: the device can be reached for calls. */
  registered: () => void;
  /** The registration is gone: the connection dropped, or the platform ended it. */
  unregistered: () => void;
  /** The platform refused a request, or the connection failed. */
  error: (error: VoiceMLError) => void;
  /** A call is arriving. */
  incoming: (call: TransportCall) => void;
}

/**
 * The options a transport takes at runtime, for later calls: the subset of
 * the Device options that concern the call's media and signalling.
 */
export interface TransportUpdateOptions {
  appName?: string | undefined;
  appVersion?: string | undefined;
  codecPreferences?: readonly string[] | undefined;
  dscp?: boolean | undefined;
  maxAverageBitrate?: number | undefined;
  maxCallSignalingTimeoutMs?: number | undefined;
  edge?: string | string[] | undefined;
  reportEdgeHint?: boolean | undefined;
}

/**
 * What a transport declares it can carry for optional call controls. A
 * transport that omits this, or a field, keeps the existing audio-only,
 * single-call behaviour and the control is reported unsupported.
 */
export interface TransportCapabilities {
  /** Adds and removes camera video on an open call with an in-dialog offer. */
  readonly video?: boolean | undefined;
  /** Holds an open call with an in-dialog offer. */
  readonly hold?: boolean | undefined;
  /** Carries more than one dialog at a time on one device. */
  readonly multiCall?: boolean | undefined;
  /** Moves call audio between calls, isolating the held one. */
  readonly mediaHandoff?: boolean | undefined;
  /** Hands a call to another device with the platform's take-over credential. */
  readonly deviceHandoff?: boolean | undefined;
  /** Subscribes to an event package of an address and delivers its notifications. */
  readonly subscriptions?: boolean | undefined;
  /** Publishes the user's own presence and keeps it, changes it and removes it. */
  readonly publish?: boolean | undefined;
}

/** A text message as it arrived, outside any call. */
export interface TransportText {
  /** The sender's address as the platform vouches for it, `sip:user@domain`. */
  from: string;
  contentType: string | undefined;
  body: string;
  /** Tells this request from every other: what a message without an ID of its own is known by. */
  requestId: string;
}

/**
 * The text messages of a transport: SIP MESSAGE outside any call.
 */
export interface TransportTexting {
  /**
   * This device's own address, `sip:user@domain`, registered or not. The
   * domain can change with a registration, when the platform names another.
   */
  readonly address: string | undefined;
  /** Whether a text can be sent: the platform takes one from a registered address only. */
  readonly ready: boolean;
  /**
   * Takes each text that arrives, and gives the SIP status to answer it
   * with. While there is none every text is refused, so that the platform
   * keeps it.
   */
  receiver: ((text: TransportText) => Promise<number>) | undefined;
  /** Sends a text. Resolves once the platform took it, and rejects when it did not or did not say. */
  send(to: string, body: string, contentType: string): Promise<void>;
}

/**
 * The event packages the platform's presence server carries, each a SIP
 * `Event` package: `dialog` is the busy lamp field, `message-summary` the
 * voicemail waiting, and `presence` what users publish.
 */
export type TransportEventPackage = 'dialog' | 'message-summary' | 'presence';

/**
 * A subscription asked of a transport: one event package on one address.
 */
export interface TransportSubscribeRequest {
  target: string;                 // user part or full address in the device's own domain
  event: TransportEventPackage;
  accept: readonly string[];      // content types the caller can parse
  expires?: number;               // seconds; the transport picks a default
}

/**
 * What a transport reports of a subscription. `onState('terminated')` is
 * final for that subscription object; whether to try again is the caller's
 * decision. A `status` is the SIP status the platform refused it with, a
 * `reason` the reason a terminating `NOTIFY` gave or a word of the
 * transport's own, and `retryAfter` the seconds the platform asked to be
 * left alone for. `initial` marks the first notification of a dialog, also
 * of one the transport made again by itself: the versions of the documents
 * start again there.
 */
export interface TransportSubscriptionHandlers {
  onNotify(notification: { body: string; contentType: string; initial?: boolean }): void;
  onState(state: 'pending' | 'active' | 'terminated', detail?: { reason?: string; status?: number; retryAfter?: number }): void;
}

/**
 * A subscription as the transport holds it: `target` is the address it
 * watches, `sip:user@domain`.
 */
export interface TransportSubscription { readonly target: string; readonly event: TransportEventPackage; close(): Promise<void> }

/**
 * A publication asked of a transport: the document for the user's own
 * address.
 */
export interface TransportPublishRequest { event: 'presence'; contentType: string; body: string; expires?: number }

/**
 * A publication as the transport holds it. `update` resolves once the
 * platform took the document and rejects when it did not; `close` removes
 * the publication and resolves once it is gone or the platform cannot be
 * told. `live` is false once the transport has given up keeping it at the
 * platform; an `update` the platform takes makes it live again. Without it,
 * a publication is taken for live until it is closed.
 */
export interface TransportPublication { readonly live?: boolean | undefined; update(body: string): Promise<void>; close(): Promise<void> }

/**
 * The event subscriptions and the publication of a transport.
 */
export interface TransportSubscriptions {
  subscribe(request: TransportSubscribeRequest, handlers: TransportSubscriptionHandlers): TransportSubscription;
  publish(request: TransportPublishRequest): Promise<TransportPublication>;
  /**
   * The name that stands for the device's own domain. The domain of
   * `texting.address` can get another name when the platform answers the
   * registration; this one stays until the device is in a different domain.
   * A target may name the domain by either. Without it, the domain of
   * `texting.address` is taken for lasting.
   */
  readonly domain?: string | undefined;
  /**
   * Resolves once a request would be sent without waiting, so that the
   * device's address is the one it is sent for. A publication's document is
   * written after it. Without it, the document is written at once.
   */
  ready?(): Promise<void>;
}

/**
 * A transport: the platform as the SDK sees it.
 */
export interface Transport extends Emitter<TransportEvents> {
  /**
   * The multi-call controls this transport can carry. Omitted by transports
   * that support only the existing single-call surface.
   */
  readonly capabilities?: TransportCapabilities | undefined;
  /** Text messages outside a call. A transport without it gives a device that has none. */
  readonly texting?: TransportTexting | undefined;
  /**
   * Event subscriptions and the publication. A transport without it, or
   * without the capability for either, gives a device that has none.
   */
  readonly subscriptions?: TransportSubscriptions | undefined;
  handlePushNotification?(payload: unknown): PushNotification | null;
  declinePushCall?(callId: string): void;

  /**
   * Who the transport registers as, when it knows better than the token
   * given last: see updateToken(). A transport without it registers as the
   * identity that token grants.
   */
  readonly identity?: string | undefined;

  /** Actual platform-reported edge, when the transport knows it. */
  readonly edge?: string | null | undefined;

  /** Reported home or registrar/credential domain, when the transport knows it. */
  readonly home?: string | null | undefined;

  /**
   * Gives the transport the device's log to write to. Called once, when the
   * device is created. A transport that logs nothing does without it.
   */
  setLogger?(logger: Logger): void;

  /**
   * Gives the transport its credential: the access token. Called when the
   * device is created and whenever its token is updated, before anything
   * else is asked of the transport.
   *
   * May throw for a token it cannot read, and goes on with the one it has.
   * A token for another identity has the old one unregistered and the new
   * one registered, each announced with its event.
   */
  updateToken(token: string): void;

  /**
   * Changes the options of later calls without recreating the transport:
   * the codec order, the Opus bitrate asked for, and the signalling timeout.
   * Calls in progress keep what they were made with. A transport without it
   * leaves the options at their construction values.
   */
  updateOptions?(options: TransportUpdateOptions): void;

  /**
   * Registers the identity of the token so that it can be reached for
   * calls. Resolves once it is registered; rejects when it cannot be.
   */
  register(): Promise<void>;

  /**
   * Unregisters the identity. Resolves once it is no longer registered.
   */
  unregister(): Promise<void>;

  /**
   * Places a call that runs the application the token grants, passing
   * params to it. The connection and initial input are opened if needed: a
   * device need not be registered to place a call. Resolves once the initial
   * INVITE is sent; rejects a setup failure before a Call can be exposed.
   * Later call failures are reported by the TransportCall's events. The
   * options are how the application wants the media of this call set up.
   */
  connect(params: Record<string, string>, options?: AcceptOptions): TransportCall | Promise<TransportCall>;

  /**
   * Captures with these constraints from now on: calls in progress change
   * over, and later ones start with them. Rejects, with nothing changed,
   * when a microphone cannot be opened. A transport without it, or without
   * useOutput or useOutputs, gives a device no `audio`.
   */
  useInput?(constraints: MediaTrackConstraints): Promise<void>;

  /**
   * Captures from this held stream from now on: calls in progress take a
   * clone of it and change over, all of them or none, and later calls are
   * given clones too. The acquisition is a promise: a call that starts
   * while it runs waits for the selection instead of opening a microphone
   * of its own. The stream belongs to the caller: what a call stops as it
   * ends is its own clone, never the stream itself. Without constraints —
   * a stream that is no microphone, such as a fileInputStream — the
   * constraints in force stay for a microphone opened later. Input changes
   * are made in the order they are asked for, the last one staying. A
   * transport without it takes selections as useInput constraints,
   * acquired per call.
   */
  useInputStream?(acquisition: Promise<MediaStream>, constraints?: MediaTrackConstraints): Promise<void>;

  /**
   * Forgets the held stream: later calls capture afresh, with these
   * constraints. Calls in progress keep the clones they have.
   */
  clearInput?(constraints: MediaTrackConstraints): Promise<void>;

  /**
   * Plays each call's remote audio through the audio helper's remote
   * processor now in force, or back to the raw stream when none is. The
   * helper calls it when a remote processor is added or removed; it is not
   * an application API.
   */
  rerouteRemote?(): Promise<void>;

  /**
   * Plays on this device from now on, calls in progress included. An empty
   * string is the browser's default.
   */
  useOutput?(deviceId: string): Promise<void>;

  /**
   * Plays on these devices from now on, all of them at once, calls in
   * progress included: every call changes over or none. An empty list is
   * the browser's default. A transport without it plays on one device at a
   * time, through useOutput.
   */
  useOutputs?(deviceIds: readonly string[]): Promise<void>;

  /**
   * Closes the connection, and opens none, until resume(): the browser is
   * putting the page in its back/forward cache, which has no room for one. It
   * is not a fault, and there is no call. A transport without it, or without
   * resume(), is left as it is.
   */
  suspend?(): void;

  /**
   * The page is back. Reports whether the identity was registered, or was to
   * be, and so is to be registered again. register() follows then, and one
   * that fails is tried again as after a connection that dropped.
   */
  resume?(): boolean;

  /**
   * Releases everything the transport holds: the calls, the registration
   * and the connection. With `pageClosing` the page is going away and the
   * user has not asked for the end: a registration through which the device
   * can be woken by push is left in place.
   */
  destroy(options?: { pageClosing?: boolean }): void;
}

/**
 * How a call ended from the far side.
 *
 * - `cancel`: a call this device had not answered was taken back: the caller
 *   gave up, or, with `answeredElsewhere`, another device of the same
 *   address answered it.
 * - `hangup`: the call ended after it was answered, with the error that
 *   ended it when one did: declined, busy, not answered, failed.
 *   `localMediaFailure` marks the media failing here for good, whose error
 *   the `Call` raises after
 *   `disconnect`, unlike one the far side sent. The code alone cannot say
 *   this: a far-side timeout carries 31003 too, and is told first.
 */
export type TransportCallEnd =
  | { cause: 'cancel'; answeredElsewhere?: boolean | undefined }
  | { cause: 'hangup'; error?: VoiceMLError | undefined; localMediaFailure?: true | undefined };

/**
 * The events of a transport call.
 */
export interface TransportCallEvents {
  /** The callee is being notified of the call. Early media is there to play when hasEarlyMedia. */
  ringing: (hasEarlyMedia: boolean) => void;
  /** The call is answered and its media is established. */
  open: () => void;
  /** The call ended from the far side. */
  closed: (end: TransportCallEnd) => void;
  /** The transport failed, in a way that does not end the call. */
  error: (error: VoiceMLError) => void;
  /** The signalling or the media of the call was lost and is being restored. */
  reconnecting: (error: VoiceMLError) => void;
  /** The signalling and the media are both back. */
  reconnected: () => void;
  /** A quality measure crossed a threshold, or the ICE connectivity was lost. */
  warning: (name: string, data?: WarningData | undefined) => void;
  /**
   * A quality measure is back within its threshold, or the ICE connectivity
   * is back. The clearing of a quality warning carries `null` as its second
   * argument; the clearing of a lost connectivity carries
   * no second argument.
   */
  warningCleared: (name: string, data?: WarningData | null) => void;
  /** A sample of the call's media. */
  sample: (sample: CallSample) => void;
  /** The input and output volumes, as fractions of the maximum. */
  volume: (inputVolume: number, outputVolume: number) => void;
  /** The audio element playing the remote audio was created. */
  audio: (audio: HTMLAudioElement) => void;
  /** A message arrived from the application. */
  messageReceived: (message: CallMessage) => void;
}

/**
 * A call as the transport holds it.
 */
export interface TransportCall extends Emitter<TransportCallEvents> {
  /** The parameters the platform sent with the call: From, CallSid, To, and the rest. */
  readonly parameters: Record<string, string>;

  /** The client-minted temporary outbound connection ID, before a CallSid exists. */
  readonly outboundConnectionId?: string | undefined;

  /** The parameters the application attached to the call. */
  readonly customParameters: ReadonlyMap<string, string>;

  /** The codec the media settled on, once it has. */
  readonly codec: Codec | undefined;

  /** The verification of the caller, when the call carries it. */
  readonly callerInfo: CallerInfo | null;

  /** Answers an incoming call and sets its media up, in this way. Resolves when it is up. */
  accept(options?: AcceptOptions): Promise<void>;

  /**
   * Declines an incoming call, and tells the caller. A bare call answers
   * 600 Busy Everywhere, which the platform relays at once; the optional
   * statusCode chooses 486, 603 or 503.
   */
  reject(options?: RejectOptions): void;

  /** Stops an incoming call locally, without telling the caller. */
  ignore(): void;

  /** Ends the call. */
  disconnect(): void;

  /** Mutes or unmutes the audio this device sends. Mutes when not told otherwise. */
  mute(shouldMute?: boolean): void;

  /** Whether the audio this device sends is muted. */
  isMuted(): boolean;

  /** Sends digits as DTMF tones: 0 to 9, *, #, and w for a pause of half a second. */
  sendDigits(digits: string): Promise<void>;

  /**
   * Puts the call on hold, or takes it off. Resolves once the platform
   * accepted the change; rejects when it refused it or the call cannot be
   * held.
   */
  hold(onHold?: boolean): Promise<void>;

  /** Whether the call is on hold. */
  isOnHold(): boolean;

  /**
   * Sends a message to the application. Resolves once the platform took
   * it; rejects when it could not be sent. The message carries the
   * voiceEventSid the Call gave it, which the platform is to quote back.
   */
  sendMessage(message: CallMessage): Promise<void>;

  /**
   * Publishes user feedback, including after the call is over. Null score means
   * the user declined. Resolves after the first attempt or buffering; transport
   * failures are logged by the transport, not rejected into the application.
   */
  postFeedback?(score: FeedbackScoreInput | null, issue: FeedbackIssue | null | undefined, direction: CallDirection): Promise<void>;

  /** The audio and video this device captures, once there is any. */
  getLocalStream(): MediaStream | undefined;

  /** The audio and video this device receives, once there is any. */
  getRemoteStream(): MediaStream | undefined;

  /**
   * Adds this camera track to an open call and renegotiates its media. The
   * caller owns the track and stops it when the change fails or video ends.
   * A transport without this method and `capabilities.video` is audio-only.
   */
  startVideo?(track: MediaStreamTrack): Promise<void>;

  /**
   * Removes this camera track from an open call and renegotiates its media.
   * The caller stops the track. Removal is idempotent for a track this call
   * no longer carries.
   */
  stopVideo?(track: MediaStreamTrack): Promise<void>;

  /**
   * The reconnect credential the platform delivered with this call, or
   * minted at its answer: what Call's connectToken carries. An extension
   * the base media contract does not have: the token rides the
   * X-VoiceML-Reconnect reply header.
   */
  readonly reconnectToken?: string | undefined;

  /**
   * Silences this call's local audio and remote playback without signalling,
   * for a handoff to another call or device. A transport that does not
   * support call handoff can omit it.
   */
  isolateAudio?(isolated: boolean): void;

  /**
   * The call's peer connection, where the transport has one. A preflight
   * test reads the ICE statistics of the call through it.
   */
  getPeerConnection?(): RTCPeerConnection | undefined;

  /**
   * Replaces the audio this device sends with the stream given, once the
   * call's media is up. The fake microphone input of a preflight test uses
   * it; an application has setAudioConstraints and setInputDevice instead.
   */
  setLocalStream?(stream: MediaStream): Promise<void>;
}
