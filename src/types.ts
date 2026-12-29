// The values a call and a device carry, in the terms the platform's
// references use. Each set of states is one constant object, and its type is
// read from it, so the two cannot differ.

/**
 * The statuses a call passes through.
 *
 * - `pending`: the call is incoming and has not been accepted.
 * - `connecting`: the call was accepted by, or placed from, this device, and its media is being set up.
 * - `ringing`: the callee has been notified of the call and has not responded.
 * - `open`: the media of the call is established.
 * - `reconnecting`: the media connection was lost and a reconnection is under way.
 * - `closed`: the call is over.
 */
export const CallStatus = {
  Pending: 'pending',
  Connecting: 'connecting',
  Ringing: 'ringing',
  Open: 'open',
  Reconnecting: 'reconnecting',
  Closed: 'closed',
} as const;

export type CallStatus = (typeof CallStatus)[keyof typeof CallStatus];

/**
 * The ways a call can go: one
 * placed from this device, or one placed to it.
 */
export const CallDirection = { Incoming: 'INCOMING', Outgoing: 'OUTGOING' } as const;

export type CallDirection = (typeof CallDirection)[keyof typeof CallDirection];

/**
 * The states of a device.
 *
 * - `unregistered`: not registered, and cannot take calls.
 * - `registering`: registering, to take calls.
 * - `registered`: registered, and can take calls.
 * - `destroyed`: destroyed, and can neither place nor take calls.
 */
export const DeviceState = {
  Unregistered: 'unregistered',
  Registering: 'registering',
  Registered: 'registered',
  Destroyed: 'destroyed',
} as const;

export type DeviceState = (typeof DeviceState)[keyof typeof DeviceState];

/**
 * A codec by name, as the browser reports it: "opus", "pcmu", "pcma", "g729".
 */
export type Codec = string;

/** The score a user gives a call. */
export type FeedbackScore = 1 | 2 | 3 | 4 | 5;

/** The primary issue a user reports. */
export type FeedbackIssue = 'one-way-audio' | 'choppy-audio' | 'dropped-call' | 'audio-latency' | 'noisy-call' | 'echo';

/** The numeric-enum member names, also accepted as feedback scores. */
export type FeedbackScoreName = 'One' | 'Two' | 'Three' | 'Four' | 'Five';

/** The numeric score or, at runtime, its numeric-enum member name. */
export type FeedbackScoreInput = FeedbackScore | FeedbackScoreName;

/**
 * A message exchanged with the application during a call, in either
 * direction. `voiceEventSid` identifies the message; the SDK fills it in
 * on a message it sends or delivers.
 */
export interface CallMessage {
  /** What the application and the client say to each other. A JSON value. */
  content: unknown;
  /** The media type of `content`. Defaults to "application/json". */
  contentType?: string | undefined;
  /** The kind of message: "user-defined-message". */
  messageType: string;
  /** The identifier of the message, for logging and tracking. */
  voiceEventSid?: string | undefined;
}

/**
 * What the browser reports about the media of a call, once a second.
 */
export interface CallSample {
  timestamp: number;
  audioInputLevel: number;
  audioOutputLevel: number;
  bytesReceived: number;
  bytesSent: number;
  packetsLost: number;
  packetsLostFraction: number;
  packetsReceived: number;
  packetsSent: number;
  codecName: string;
  jitter: number;
  /** The local address of the ICE pair in use. Undefined while the browser reports none. */
  localAddress?: string | undefined;
  /** The mean opinion score, 1 to about 4.5. Null while a measure it needs is missing. */
  mos: number | null;
  /** The remote address of the ICE pair in use. Undefined while the browser reports none. */
  remoteAddress?: string | undefined;
  /** The round trip in milliseconds. Undefined until the browser has measured one. */
  rtt: number | undefined;
  totals: {
    bytesReceived: number;
    bytesSent: number;
    packetsLost: number;
    packetsLostFraction: number;
    packetsReceived: number;
    packetsSent: number;
  };
}

/**
 * What a quality warning carries: the measure that crossed its threshold,
 * the values that did, the samples they came from, and the threshold.
 */
export interface WarningData {
  name: string;
  values: number[];
  samples: CallSample[];
  /** The measure itself, for a warning that is not about single samples. */
  value?: number;
  threshold: { name: 'min' | 'max' | 'maxAverage' | 'minStandardDeviation'; value: number };
}

/**
 * Whether the caller's identity was verified, for a call that carries the
 * verification of its caller. Null when the call carries none.
 */
export interface CallerInfo {
  isVerified: boolean;
}

/**
 * How the media of one call is set up: what
 * call.accept() takes, and device.connect() besides its own options.
 */
export interface AcceptOptions {
  /**
   * The configuration of the call's RTCPeerConnection. What it leaves out is
   * as for every call: without `iceServers` those of the device are used.
   */
  rtcConfiguration?: RTCConfiguration;

  /**
   * How the call opens its initial microphone. Only `audio` counts here:
   * calls start without camera capture, and video is added to an open call
   * with device.meeting.startVideo(). This takes the place of
   * device.audio.setAudioConstraints() for this call. A microphone chosen
   * with device.audio.setInputDevice() is open already and is used as it is.
   */
  rtcConstraints?: MediaStreamConstraints;
}

/** The SIP responses a decline can be answered with. */
export type RejectStatusCode = 486 | 603 | 503;

/**
 * What `call.reject()` takes, a VoiceML addition: the SIP response the
 * decline is answered with. A bare `reject()` answers 600 Busy Everywhere,
 * which the platform also reports when a client declines; the explicit
 * `statusCode` lets the application pick the 4xx it wants.
 */
export interface RejectOptions {
  /**
   * The SIP response to decline with: 486 when the client is busy, 603 when
   * it declines, 503 when the application cannot take the call.
   */
  statusCode?: RejectStatusCode;
}

/** Whether a subscription control can be used on this device and transport. */
export type SubscriptionCapability =
  | { status: 'supported' }
  | { status: 'unsupported'; reason: string };

/** What became of a subscription control. */
export type SubscriptionResult =
  | { status: 'ok' }
  | { status: 'unsupported' | 'refused' | 'failed'; reason: string };

/** The lifecycle of one event subscription. */
export type SubscriptionState = 'pending' | 'active' | 'refused' | 'terminated';

/** The state of one busy lamp field line. */
export type BlfLineState = 'idle' | 'ringing' | 'busy' | 'unknown';

/** One watched busy lamp field line. */
export interface BlfLine {
  readonly target: string;
  readonly state: BlfLineState;
  /** The direction of the newest dialog, when the notification says. */
  readonly direction?: 'inbound' | 'outbound';
  readonly subscription: SubscriptionState;
  readonly updatedAt: number;
}

/** The voicemail waiting state of the device's own address. */
export interface VoicemailState {
  readonly waiting: boolean;
  readonly newMessages?: number;
  readonly oldMessages?: number;
  readonly newUrgent?: number;
  readonly oldUrgent?: number;
  readonly subscription: SubscriptionState;
  readonly updatedAt: number;
}

/** A user's published presence status. */
export type PresenceStatus = 'available' | 'away' | 'busy' | 'dnd' | 'offline' | 'unknown';

/** One watched presence address. */
export interface PresenceEntry {
  readonly target: string;
  readonly status: PresenceStatus;
  readonly note?: string;
  readonly subscription: SubscriptionState;
  readonly updatedAt: number;
}

/** The presence published by this device. */
export interface PresencePublished {
  readonly status: PresenceStatus;
  readonly note?: string;
}

/** What this device and transport support for presence. */
export interface PresenceCapabilities {
  readonly watch: SubscriptionCapability;
  readonly publish: SubscriptionCapability;
}
