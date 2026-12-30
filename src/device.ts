// Device: a softphone in a page or an app, as the application holds it.
//
// A Device is created with an access token and holds a transport. It
// registers the identity the token grants, so that it can be reached for
// calls; it places calls; and it raises an event for each call that
// arrives. No connection is opened when a Device is created: one is opened
// by register(), or by the first connect().
//
// The Device holds the rules of its own life: which state follows which,
// what each method does in each state, and which event announces each
// change. The transport underneath reaches the platform and reports what
// happened there.

import { Call, callTransport } from './call.js';
import { PublicEmitter, detached, reportUncaught, runAll } from './emitter.js';
import { asVoiceMLError, ErrorCode, InvalidArgumentError, InvalidStateError, NotSupportedError, voiceMLError } from './errors.js';
import type { VoiceMLError } from './errors.js';
import { callIsOpen, controlOk, controlUnsupported, controlValue, deviceCallCapabilities } from './multicall.js';
import type { CallControlResult, DeviceCallCapabilities } from './multicall.js';
import { AudioHelper, inInputTurn } from './media/audio-helper.js';
import type { AudioSink } from './media/audio-helper.js';
import { Blf } from './blf/index.js';
import { MeetingMedia } from './media/meeting.js';
import { MediaRuntime } from './media/runtime.js';
import { Messages } from './messaging/messages.js';
import { Presence } from './presence/index.js';
import { SubscriptionManager } from './subscriptions/index.js';
import { Voicemail } from './voicemail/index.js';
import { Logger, detachLogger, followingLogger, parseLogLevel } from './logger.js';
import type { LogLevel } from './logger.js';
import { PreflightTest } from './preflight.js';
import { decodeConnectToken } from './connect-token.js';
import type { PreflightTestOptions } from './preflight.js';
import { SipTransport } from './sip/sip-transport.js';
import type { SipTransportOptions } from './sip/sip-transport.js';
import { clientAliasDomain, decodeToken, directIdentity, isClientIdentity, tokenLifetimeLeft } from './token.js';
import type { Transport, TransportCall, TransportEvents, TransportUpdateOptions } from './transport.js';
import { SoundName, Sounds, sharedAudioContext } from './media/sounds.js';
import type { SoundUrls } from './media/sounds.js';
import type { PushNotification } from './push/types.js';
import { DeviceState } from './types.js';
import type { AcceptOptions, DeviceState as DeviceStateName } from './types.js';
import { VERSION } from './version.js';

/**
 * The events a Device raises.
 */
export interface DeviceEvents extends Pick<TransportEvents, 'incomingPush' | 'callEndedPush' | 'wakeTimeout'> {
  /** The device was destroyed: it can no longer place or take calls. */
  destroyed: () => void;
  /**
   * A fault of the device: its registration, its connection or its token. The
   * call is given when the token was refused for one. What goes wrong with a
   * call is raised on the call.
   */
  error: (error: VoiceMLError, call?: Call) => void;
  /** A call is arriving. */
  incoming: (call: Call) => void;
  /** The device is registered, and can take calls. */
  registered: () => void;
  /** The device is registering. */
  registering: () => void;
  /** The token is about to expire: fetch a new one and pass it to updateToken(). */
  tokenWillExpire: (device: Device) => void;
  /** The device is no longer registered: it unregistered, or lost its registration. */
  unregistered: () => void;
}

/**
 * What device.connect() takes.
 */
export interface ConnectOptions extends AcceptOptions {
  /**
   * The parameters the application receives with the call: `To` and
   * whatever else it reads. Keys and values together may be at most 800 UTF-8 bytes, and
   * nothing in them is to be trusted: anyone can pass anything. An application
   * parameter carried by the access token wins over one of the same name
   * given here (the precedence the platform applies).
   */
  params?: Record<string, string>;

  /**
   * The {@link Call.connectToken} of a call this device takes over: the
   * manual reconnect the platform supports (the token contract the platform
   * matches). The token is parsed before the call is placed - a malformed
   * one throws at once with 'Cannot parse connectToken', one without a
   * CallSid or credential with 'Invalid connectToken' - and the call the
   * token names must be one this same account, identity and registration
   * domain can take: the platform checks it and refuses otherwise. `params`
   * is ignored then: the custom parameters of that call are sent again.
   */
  connectToken?: string;

  /**
   * Rings the client `params.To` names (`client:alice`) without running the
   * application: the call goes from one client to the other, which lets both
   * send camera video. The access token must grant it, with
   * `grants.voice.outgoing.direct: true`; the call is refused otherwise. As no
   * application runs, there is no TwiML, no recording and no callback to it,
   * and the call has no CallSid. A VoiceML addition.
   */
  direct?: boolean;
}

/**
 * What a Device is created with.
 */
export interface DeviceOptions {
  /**
   * Whether an `incoming` event is raised while the device is already on a
   * call. Default false: the arriving call is ignored here, and goes on
   * ringing wherever else the identity is registered.
   */
  allowIncomingWhileBusy?: boolean;

  /**
   * Twilio Voice SDK-compatible edge selection hint. VoiceML deliberately
   * treats names, arrays and `roaming` as opaque: account-domain routing or
   * explicit `sip.domain` / `sip.server` settings always choose the route.
   * Unknown values never become hostnames and never prevent a call.
   */
  edge?: string | string[];

  /**
   * Reports the sanitized edge hint on REGISTER and outgoing INVITE for
   * platform-side debugging. Default false. Reporting never affects routing.
   */
  reportEdgeHint?: boolean;

  /** Override browser media enumeration for this Device only. */
  enumerateDevices?: MediaDevices['enumerateDevices'];

  /** Override browser microphone/camera capture for this Device only. */
  getUserMedia?: MediaDevices['getUserMedia'];

  /** Override the MediaStream constructor for this Device and its SIP media handler. */
  MediaStream?: typeof MediaStream;

  /** Override the RTCPeerConnection constructor for this Device and its SIP media handler. */
  RTCPeerConnection?: typeof RTCPeerConnection;

  /**
   * The name of the application, included as publisher metadata with call
   * feedback when the built-in transport is used. A custom transport decides
   * its own publication behavior.
   */
  appName?: string;

  /**
   * The version of the application, included with `appName` in feedback metadata.
   */
  appVersion?: string;

  /**
   * The preferred audio codecs: the same list `sip.codecPreferences` takes,
   * and overridden by it. Used when the
   * device builds its own SipTransport; a custom `transport` ignores it.
   */
  codecPreferences?: readonly string[];

  /**
   * The average bitrate of Opus to ask the far side for at most, in bits a
   * second: from 6000 to 510000, and any other value is ignored. The same
   * as `sip.maxAverageBitrate`, and overridden by it. A custom `transport`
   * ignores it.
   */
  maxAverageBitrate?: number;

  /**
   * Marks the audio of calls as high priority on the network: the DSCP
   * marking of the media packets, in the browsers that do it. Defaults to
   * `true`. The same as `sip.dscp`, and overridden by it. A custom
   * `transport` ignores it.
   */
  dscp?: boolean;

  /**
   * A stream to use as the audio input of every call in place of the
   * microphone: no permission is asked for and no microphone is opened.
   * Each call takes a clone of it, so closing the call leaves the stream
   * to the application. A selection made afterwards with
   * `device.audio.setInputDevice` replaces it, and `device.audio` is not
   * told of the stream: its `inputDevice` and `inputStream` stay what was
   * selected there. A local processor of `device.audio.addProcessor` does
   * not apply to it: the stream is the call's input as it is. The
   * constraints of `setAudioConstraints` stay in force for a microphone
   * opened later. A custom `transport` decides what it does with it.
   *
   * `updateOptions({ fileInputStream })` replaces the input of the calls in
   * progress, all of them or none, as well as of later calls. It throws
   * `InvalidArgumentError` for a value that is not a MediaStream and
   * `NotSupportedError` for a transport without `useInputStream`, in both
   * cases before any option is applied. If a call in progress cannot change
   * over, the input stays as it was and the failure is raised as the
   * device's `error`; the other options given with it are applied.
   */
  fileInputStream?: MediaStream;

  /**
   * Asks the user to confirm leaving or reloading the page while on a
   * call. `true` uses the SDK's message; a string is the message. Default
   * false.
   */
  closeProtection?: boolean | string;

  /**
   * Plays default digit sounds with audio elements instead of AudioContext.
   * Other sounds and the application's own URLs always use audio elements.
   * Default false.
   */
  disableAudioContextSounds?: boolean;

  /**
   * Sounds of the application's own in place of the SDK's: the URL of an
   * audio file for each name of `Device.SoundName`.
   * `device.audio.incoming(false)` and its like turn a sound off.
   */
  sounds?: SoundUrls;

  /**
   * How much the SDK logs: a level by name or by number, 0 (trace) to 5
   * (silent). Default "error".
   */
  logLevel?: LogLevel;

  /**
   * For how long after its signalling connection drops a call has it retried
   * at least once a second, in milliseconds, for the edge the call is on.
   * The same as `sip.maxCallSignalingTimeoutMs`, and overridden by it. A
   * custom `transport` ignores it. Default 0.
   */
  maxCallSignalingTimeoutMs?: number;

  /**
   * How long before the token expires that `tokenWillExpire` is raised, in
   * milliseconds. Default 10000.
   */
  tokenRefreshMs?: number;

  /**
   * The most live event subscriptions the device holds across BLF, voicemail
   * waiting and presence. Default 50.
   */
  maxSubscriptions?: number;

  /**
   * What carries the device's signalling and its calls' media. Supply either
   * a custom `transport` or `sip` options to construct a SipTransport.
   */
  transport?: Transport;

  /**
   * Options for the built-in SIP-over-WSS transport (`SipTransport`). Used
   * when `transport` is not supplied directly. `domain` may be left out:
   * the device derives it from the token's account, as the alias the
   * platform resolves to the account's client domain.
   */
  sip?: Omit<SipTransportOptions, 'domain'> & { domain?: string | undefined };
}

/**
 * The options that may be changed after a Device is created.
 */
export type UpdateDeviceOptions = Omit<DeviceOptions, 'transport' | 'sip' | 'enumerateDevices' | 'getUserMedia' | 'MediaStream' | 'RTCPeerConnection'>;

interface ResolvedOptions {
  allowIncomingWhileBusy: boolean;
  tokenRefreshMs: number;
  maxSubscriptions: number;
}

const DEFAULT_TOKEN_REFRESH_MS = 10_000;
const DEFAULT_MAX_SUBSCRIPTIONS = 50;
const DEFAULT_CLOSE_PROTECTION_MESSAGE = 'A call is currently in progress. Leaving or reloading the page will end the call.';
const INVALID_TOKEN_MESSAGE = 'Parameter "token" must be of type "string".';

// The faults of an access token. They are the device's, whose token it is,
// also when it is a call they were found by.
const TOKEN_FAULTS: ReadonlySet<number> = new Set([
  ErrorCode.AccessTokenInvalidVoice,
  ErrorCode.AccessTokenExpiredVoice,
  ErrorCode.Authorization,
  ErrorCode.AccessTokenSignatureValidationFailed,
  ErrorCode.NoValidAccount,
  ErrorCode.AccessTokenInvalid,
  ErrorCode.AccessTokenExpired,
  ErrorCode.AccessTokenExpirationTooLong,
]);

// The expiry notice for one token is given again after each connection in its
// last seconds, and when updateToken() is given that token once more. The
// SDK has a round trip to the platform in between, which this stands for.
const REPEATED_NOTICE_MS = 1_000;

/** The lead of the expiry notice: what was given, when it makes sense. */
/**
 * A MediaStream, or an object that can stand in for one: a call takes its
 * audio tracks from a clone of it. A plain object is refused here rather
 * than failing every later call.
 */
function isMediaStream(value: unknown): value is MediaStream {
  if (typeof MediaStream === 'function' && value instanceof MediaStream) {
    return true;
  }

  if (value === null || typeof value !== 'object') {
    return false;
  }

  const stream = value as Partial<Record<'getAudioTracks' | 'clone', unknown>>;
  return typeof stream.getAudioTracks === 'function' && typeof stream.clone === 'function';
}

function refreshLead(given: number | undefined): number {
  return typeof given === 'number' && given >= 0 ? given : DEFAULT_TOKEN_REFRESH_MS;
}

function subscriptionLimit(given: number | undefined): number {
  if (given === undefined) {
    return DEFAULT_MAX_SUBSCRIPTIONS;
  }
  if (!Number.isInteger(given) || given < 1) {
    throw new InvalidArgumentError('The maxSubscriptions option must be a positive integer.');
  }
  return given;
}

/** The options of the Device that are the transport's here. */
const TRANSPORT_OPTIONS = ['appName', 'appVersion', 'codecPreferences', 'dscp', 'edge', 'maxAverageBitrate', 'maxCallSignalingTimeoutMs', 'reportEdgeHint'] as const;

/** The transport that was given, or the built-in one. */
function transportOf(token: string, options: DeviceOptions | undefined, runtime: MediaRuntime): Transport {
  if (options?.transport) {
    return options.transport;
  }

  const sip = { ...options?.sip };
  const domain = sip.domain ?? clientAliasDomain(token);
  if (!domain) {
    throw new InvalidArgumentError(
      'The token names no account, so no client domain follows from it: pass `sip: { domain }` or a `transport` of your own',
    );
  }

  return new SipTransport({
    ...sip,
    domain,
    mediaRuntime: runtime,
    ...Object.fromEntries(TRANSPORT_OPTIONS.map((name) => [name, sip[name] ?? options?.[name]])),
  });
}

function supportsVideo(transport: Transport): boolean {
  return transport.capabilities?.video === true;
}

// Has the calls of a transport played on these speakers.
async function playOn(transport: Transport, deviceIds: readonly string[]): Promise<void> {
  if (transport.useOutputs) {
    await transport.useOutputs(deviceIds);
  } else if (deviceIds.length <= 1) {
    // With nothing left to play on, back to the browser's default.
    await transport.useOutput!(deviceIds[0] ?? '');
  } else {
    throw new NotSupportedError('This transport plays on one speaker at a time.');
  }
}

// The parameters of a call, checked. A connectToken takes a call over: the
// custom parameters it captured are sent, and not `params`, and the token itself
// reaches the INVITE's reconnect header (the platform's redemption).
// A malformed token throws at once, with the exact text, before anything is sent.
function paramsOf(options: ConnectOptions): Record<string, string> {
  if (options.direct) {
    if (options.connectToken) {
      throw new InvalidArgumentError('A direct call cannot take over another call.');
    }
    if (directIdentity(options.params?.To) === undefined) {
      throw new InvalidArgumentError('A direct call needs a client in params.To, as client:alice.');
    }
  }
  const params = { ...(connectTokenParams(options) ?? options.params) };
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const [key, value] of Object.entries(params)) {
    bytes += encoder.encode(key).length + encoder.encode(value).length;
    if (bytes > 800) throw voiceMLError(ErrorCode.MaxParameterLengthExceeded);
  }
  return params;
}

/** The customParameters a connectToken captured, or undefined without one.
 * The rule: they take the place of `params`, and the call's captured
 * From/To/CallSid do NOT become the INVITE's target. A malformed token
 * throws at once, with the exact text, before anything is sent. */
function connectTokenParams(options: ConnectOptions): Record<string, string> | undefined {
  const presented: unknown = options.connectToken;
  if (presented === undefined || presented === null || presented === '') {
    return undefined;
  }

  if (typeof presented !== 'string') {
    throw new InvalidArgumentError('Cannot parse connectToken');
  }

  return decodeConnectToken(presented).customParameters;
}

/** The log of a device: at the level it was given, or following the shared `Logger`. */
function deviceLogger(level: LogLevel | undefined): Logger {
  if (level === undefined) {
    return followingLogger('Device');
  }
  return new Logger('Device', parseLogLevel(level));
}

export class Device extends PublicEmitter<DeviceEvents> {
  /** The states of a device. */
  static readonly State = DeviceState;

  /** The events a device raises, by name. */
  static readonly EventName = {
    Error: 'error',
    Incoming: 'incoming',
    IncomingPush: 'incomingPush',
    CallEndedPush: 'callEndedPush',
    WakeTimeout: 'wakeTimeout',
    Destroyed: 'destroyed',
    Unregistered: 'unregistered',
    Registering: 'registering',
    Registered: 'registered',
    TokenWillExpire: 'tokenWillExpire',
  } as const;

  /** The names of the sounds the SDK plays. */
  static readonly SoundName = SoundName;

  /** The name of this package. */
  static readonly packageName = '@voicetel.com/voiceml-rtc';

  /** The version of this package. */
  static readonly version = VERSION;

  /**
   * Runs a connectivity test: one call to the token's application, measured.
   * The test is returned at once, in `connecting` state, and ends itself in
   * `completed` or `failed`. The application's TwiML governs the call - a
   * declined call completes the test with an empty report.
   */
  static runPreflight(token: string, options: PreflightTestOptions = {}): PreflightTest {
    return new PreflightTest(token, options);
  }

  /** The extension of a sound file this browser can play. */
  static get extension(): 'mp3' | 'ogg' {
    if (typeof document === 'undefined') {
      return 'ogg';
    }

    try {
      return document.createElement('audio').canPlayType("audio/ogg;codecs='vorbis'").replace(/no/, '') ? 'ogg' : 'mp3';
    } catch {
      return 'mp3';
    }
  }

  /**
   * The audio context the digits are played with, which all devices share.
   * Undefined in a browser without one.
   */
  static get audioContext(): AudioContext | undefined {
    return sharedAudioContext();
  }

  /**
   * Whether this SDK runs in the current browser: it needs a peer
   * connection and a microphone.
   */
  static get isSupported(): boolean {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      return false;
    }

    return typeof window.RTCPeerConnection === 'function' && typeof navigator.mediaDevices?.getUserMedia === 'function';
  }

  private readonly log: Logger;
  private readonly mediaRuntime: MediaRuntime;
  private readonly transport: Transport;
  private readonly options: ResolvedOptions;
  /**
   * The microphones and speakers of the machine, and which are used. Null
   * where the browser has no media devices.
   */
  readonly audio: AudioHelper | null;

  /**
   * Meeting media capabilities, camera selection and opt-in camera video.
   * Calls start audio-only; a supported SIP transport adds video with a
   * re-INVITE when the application calls `device.meeting.startVideo(call)`.
   * Screen sharing and meeting handoff remain unsupported. See
   * [docs/meeting-media.md](docs/meeting-media.md).
   */
  readonly meeting: MeetingMedia;

  /**
   * Text messages to and from this device's address, outside any call: SMS
   * and messages between extensions. A VoiceML extension. Texts are refused,
   * and the platform keeps them, until `device.messages.setHandler()` is
   * given something to take them with. See [docs/messaging.md](docs/messaging.md).
   */
  readonly messages: Messages;

  /**
   * Busy lamp field: watch extensions, and read whether each is idle, ringing
   * or busy. A VoiceML extension. Nothing is subscribed until
   * `device.blf.watch()` is called.
   */
  readonly blf: Blf;

  /**
   * Voicemail waiting for this device's own address: whether messages wait,
   * and how many. A VoiceML extension. Nothing is subscribed until
   * `device.voicemail.watch()` is called.
   */
  readonly voicemail: Voicemail;

  /**
   * Presence: watch the status other users publish, and publish the signed-in
   * user's own. A VoiceML extension. Nothing is subscribed or published until
   * `device.presence.watch()` or `device.presence.publish()` is called.
   */
  readonly presence: Presence;

  /** What the three above share: one cap, one backoff, one release. */
  private readonly subscriptions: SubscriptionManager;
  private readonly sounds: Sounds;
  private readonly callsList = new Set<Call>();
  /** The incoming calls that were neither connected nor ended yet. */
  private readonly arriving = new Set<Call>();
  /** Outgoing calls in the setup that precedes exposing their Call. */
  private placingCalls = 0;
  /** Serializes the additive multi-call controls, so swaps and holds do not interleave. */
  private controlChain: Promise<unknown> = Promise.resolve();
  /** The incoming call being accepted by answerWaiting(), which holds the others instead of replacing them. */
  private concurrentAccept: Call | undefined;
  /**
   * The original call of each consultation call, until the consultation is
   * cancelled. That may come after either has ended, or never: an entry is
   * held only for as long as the application holds the consultation call.
   */
  private readonly consultCalls = new WeakMap<Call, Call>();
  private tokenValue: string;
  private stateValue: DeviceStateName = 'unregistered';
  /** The application registration operation most recently started. */
  private registrationGeneration = 0;
  private identityValue: string | null = null;
  /** The transport has had a connection to the platform. */
  private connected = false;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** The expiry notice given last: for which token, and when. */
  private lastNotice: { token: string | undefined; at: number } = { token: undefined, at: 0 };
  private onBeforeUnload: ((event: BeforeUnloadEvent) => void) | undefined;
  private onPageHide: ((event: PageTransitionEvent) => void) | undefined;
  private onPageShow: ((event: PageTransitionEvent) => void) | undefined;
  /** The page is in the back/forward cache, or on its way there. */
  private suspended = false;
  /** The expiry notice was still to come then. */
  private expiryNoticeDue = false;

  private adoptToken(token: string): void {
    try {
      this.transport.updateToken(token);
    } catch (error) {
      this.transport.destroy();
      throw error;
    }
  }

  constructor(token: string, options: DeviceOptions = {}) {
    super();

    if (typeof token !== 'string') {
      throw new InvalidArgumentError(INVALID_TOKEN_MESSAGE);
    }
    const maxSubscriptions = subscriptionLimit(options.maxSubscriptions);

    this.mediaRuntime = new MediaRuntime(options);
    this.transport = transportOf(token, options, this.mediaRuntime);
    this.adoptToken(token);
    if (options.fileInputStream) {
      // No microphone is opened for a call of this device: each takes a clone
      // of the stream, as it does of a microphone chosen with setInputDevice.
      void this.transport.useInputStream?.(Promise.resolve(options.fileInputStream)).catch(() => undefined);
    }
    this.tokenValue = token;
    this.options = {
      allowIncomingWhileBusy: options.allowIncomingWhileBusy === true,
      tokenRefreshMs: refreshLead(options.tokenRefreshMs),
      maxSubscriptions,
    };
    this.log = deviceLogger(options.logLevel);
    if (options.appName !== undefined || options.appVersion !== undefined) {
      this.log.debug(`Application: ${options.appName ?? ''} ${options.appVersion ?? ''}`.trim());
    }

    this.transport.setLogger?.(this.log);
    this.sounds = new Sounds(
      (message) => this.log.warn(message),
      options.sounds,
      options.disableAudioContextSounds === true,
      () => this.audio?.digits() ?? true,
    );
    this.audio = this.createAudio(Boolean(options.fileInputStream));
    this.meeting = new MeetingMedia(this.mediaRuntime.devices, supportsVideo(this.transport), this.mediaRuntime);
    this.messages = new Messages(this.transport, this.log);
    this.subscriptions = new SubscriptionManager(this.transport, { maxSubscriptions, log: this.log });
    this.blf = new Blf(this.subscriptions);
    this.voicemail = new Voicemail(this.subscriptions);
    this.presence = new Presence(this.subscriptions);
    this.transport.on('connected', () => this.onConnected());
    this.transport.on('registering', () => this.onRegistering());
    this.transport.on('registered', () => this.onRegistered());
    this.transport.on('unregistered', () => {
      // Without a connection nobody can say that the caller gave up.
      this.sounds.stop('incoming');
      this.onUnregistered();
    });
    this.transport.on('error', (error) => this.onTransportError(error));
    this.transport.on('incoming', (call) => this.onIncoming(call));
    this.transport.on('incomingPush', (notification) => this.emit('incomingPush', notification));
    this.transport.on('callEndedPush', (notification) => this.emit('callEndedPush', notification));
    this.transport.on('wakeTimeout', (notification) => this.emit('wakeTimeout', notification));

    this.setCloseProtection(options.closeProtection);
    this.watchPage();
  }

  /**
   * The state of the device: unregistered, registering, registered or
   * destroyed.
   */
  get state(): DeviceStateName {
    return this.stateValue;
  }

  /** Deliver a native notification when the adapter has no notification listener. */
  handlePushNotification(payload: unknown): PushNotification | null {
    if (this.stateValue === 'destroyed') return null;
    return this.transport.handlePushNotification?.(payload) ?? null;
  }

  /** Decline a parked call before its SIP invitation arrives. */
  declinePushCall(callId: string): void {
    if (this.stateValue !== 'destroyed') this.transport.declinePushCall?.(callId);
  }

  /**
   * The token the device was given last, and connects with.
   */
  get token(): string {
    return this.tokenValue;
  }

  /**
   * The identity the device registered as, which its token grants. Null
   * until the device has registered.
   */
  get identity(): string | null {
    return this.identityValue;
  }

  /** The actual platform-reported edge, or null when it is not known. */
  get edge(): string | null {
    return this.transport.edge ?? null;
  }

  /** The reported home, registered domain or current credential domain, when known. */
  get home(): string | null {
    return this.transport.home ?? null;
  }

  /**
   * Whether the device is on a call.
   */
  get isBusy(): boolean {
    return this.activeCall() !== undefined;
  }

  /**
   * The calls the device is on. A call leaves the list when it is over.
   */
  get calls(): Call[] {
    return [...this.callsList];
  }

  /**
   * What additive multi-call controls this device can carry. A control that
   * is not supported is reported unsupported here and by its method; the
   * SDK never emulates it.
   */
  get capabilities(): DeviceCallCapabilities {
    return deviceCallCapabilities(this.transport);
  }

  /**
   * Calls that are being set up or are open and not on hold. The list is a
   * snapshot; calls still in `pending` are in `waitingCalls`.
   */
  get activeCalls(): Call[] {
    return this.calls.filter((call) => {
      const status = call.status();
      return status !== 'pending' && status !== 'closed' && !call.isOnHold();
    });
  }

  /**
   * Open calls currently on hold, isolated from the device's microphone and
   * playback. A call leaves the list when it is resumed or ends.
   */
  get heldCalls(): Call[] {
    return this.calls.filter((call) => call.status() !== 'closed' && call.isOnHold());
  }

  /**
   * Incoming calls waiting to be answered, accepted, rejected or ignored.
   */
  get waitingCalls(): Call[] {
    return this.calls.filter((call) => call.status() === 'pending');
  }

  /**
   * Registers the device, so that it can take calls. `registering` is
   * raised at once and `registered` once the platform has it. A failure is
   * reported with `error`, leaves the device unregistered, and rejects the
   * promise.
   *
   * Throws unless the device is unregistered. Call it from a user gesture,
   * such as a click: browsers let only a gesture start the audio a call
   * plays.
   */
  async register(): Promise<void> {
    if (!this.inState('unregistered')) {
      throw new InvalidStateError(`Attempt to register when device is in state "${this.stateValue}". Must be "unregistered".`);
    }

    // A later register() or unregister() makes this operation stale: its
    // completion then leaves the state and the error to the newer one.
    const generation = ++this.registrationGeneration;
    // What a listener throws here is the caller's, once the registration it
    // asked for is through.
    const thrown: unknown[] = [];
    try {
      this.setState('registering');
    } catch (error) {
      thrown.push(error);
    }

    try {
      await this.transport.register();
    } catch (error) {
      thrown.forEach(reportUncaught);
      // The device may have changed state while the transport worked: a
      // destroyed device is left alone, and one unregistered by the way is
      // not unregistered again. The state is read through inState, which
      // keeps the type of the state whole across the await.
      if (this.inState('destroyed')) {
        return;
      }

      throw this.registrationFailed(error, generation);
    }

    // A transport that resolves without having reported the registration
    // has still registered: its promise is the contract. One that reported it
    // may have lost it again by now.
    if (generation === this.registrationGeneration && this.inState('registering')) {
      detached(() => this.onRegistered());
    }
    if (thrown.length > 0) {
      throw thrown[0];
    }
  }

  /** Settles a failed register(): the error its promise rejects with. */
  private registrationFailed(error: unknown, generation: number): VoiceMLError {
    const failure = asVoiceMLError(error);
    // A newer registration cycle owns the state and the error event now;
    // only this call's own promise hears of the failure.
    if (generation !== this.registrationGeneration) {
      return failure;
    }

    if (this.inState('registering')) {
      detached(() => this.setState('unregistered'));
    }

    // A page put in the cache gave the request up: that is no fault.
    if (!this.suspended) {
      detached(() => this.emit('error', failure));
    }
    return failure;
  }

  /**
   * Unregisters the device, so that it no longer takes calls. `unregistered`
   * is raised once the platform has let the registration go. A call in
   * progress is not ended. A status published with `presence.publish()` is
   * removed first. A failure is reported with `error` and rejects the promise.
   *
   * Throws unless the device is registered.
   */
  async unregister(): Promise<void> {
    if (!this.inState('registered')) {
      throw new InvalidStateError(`Attempt to unregister when device is in state "${this.stateValue}". Must be "registered".`);
    }

    const generation = ++this.registrationGeneration;
    // A user who takes no calls here is not published from here either. The
    // platform takes the removal only from a registered device, so it goes first.
    const leaving = this.presence.leave();
    if (leaving) {
      await leaving;
      if (this.inState('destroyed')) {
        return;
      }
    }
    try {
      await this.transport.unregister();
    } catch (error) {
      const failure = asVoiceMLError(error);
      if (!this.inState('destroyed')) {
        detached(() => this.emit('error', failure));
      }

      throw failure;
    }

    // A transport may announce unregistered before its promise resolves. If
    // that listener started a new registration, this continuation is stale.
    if (generation === this.registrationGeneration) {
      detached(() => this.onUnregistered());
    }
  }

  /**
   * Places a call once its initial input and signalling setup have succeeded.
   * A microphone the browser refused is the call's own failure: the call is
   * returned in `connecting`, then ends — `disconnect`, then `error` (31401
   * for a refusal, 31402 for anything else the browser gave). Any other
   * early failure rejects without exposing a Call.
   * Once the call is returned its status is `connecting` until the platform
   * reports progress; later failures are raised by its events. The device
   * need not be registered to place a call.
   *
   * Throws if the connectToken it is given cannot be read, or if the device
   * is destroyed, is already on a call, or has another outgoing call in
   * early setup.
   */
  async connect(options: ConnectOptions = {}): Promise<Call> {
    this.throwIfDestroyed();

    if (this.placingCalls > 0 || this.activeCall()) {
      throw new InvalidStateError('A Call is already active');
    }

    const params = paramsOf(options);
    const media = await this.placeCallTransport(options, params);

    // An incoming call accepted during setup is replaced by the outgoing
    // one being placed. Track the outgoing call first, so a listener of the
    // replaced call that accepts another call or calls disconnectAll() reaches
    // it too. A listener may throw, and the device may be gone by now: this
    // call is not exposed live then, but its resources still belong here.
    const replacing = this.activeCall();
    const call = this.trackCall(media, 'OUTGOING');
    try {
      replacing?.disconnect();
      this.throwIfDestroyed();
    } catch (error) {
      if (call.status() !== 'closed') {
        call.disconnect();
      }
      throw error;
    }

    if (!this.connected) {
      this.onConnected();
    }
    for (const pending of this.callsList) pending.ignore();
    this.sounds.stop('incoming');

    return call;
  }

  /**
   * Places another outgoing call while the calls already on the device
   * stay up. The call that was active is put on hold first, and the new
   * call opens as the active one. Requires the `multiCall` capability; a
   * transport that cannot carry several calls reports unsupported and
   * changes nothing. When this rejects, the call that was held is resumed;
   * a call that fails after it was returned leaves it on hold.
   */
  async connectAdditional(options: ConnectOptions = {}): Promise<CallControlResult<Call>> {
    this.throwIfDestroyed();
    const capability = this.capabilities.multiCall;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot carry more than one call.');
    }

    const params = paramsOf(options);
    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      this.throwIfCallIsSettingUp();
      const held = await this.holdActiveCalls();
      const media = await this.placeAfterHold(held, options, params);
      const call = this.exposeOutgoing(media);
      return controlValue(call);
    });
  }

  /**
   * Answers a waiting incoming call without dropping the calls already on
   * the device: the active call is put on hold first, isolated from the
   * microphone and playback, and the incoming call becomes the active one.
   * The call must still be `pending`. While another call is still being set
   * up it rejects and the call stays waiting. Requires the `callWaiting`
   * capability; unsupported transports report unsupported and leave the call
   * waiting.
   */
  async answerWaiting(call: Call, options: AcceptOptions = {}): Promise<CallControlResult<Call>> {
    this.throwIfDestroyed();
    const capability = this.capabilities.callWaiting;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot carry more than one call.');
    }

    this.requireCallOfDevice(call);
    if (call.status() !== 'pending') {
      throw new InvalidStateError('The call is not waiting to be answered.');
    }

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      if (!this.callsList.has(call) || call.status() !== 'pending') {
        throw new InvalidStateError('The call is no longer waiting.');
      }
      // One that is not open yet cannot be held, and would open beside this one.
      this.throwIfCallIsSettingUp();
      const held = await this.holdActiveCalls(call);
      if (call.status() !== 'pending') {
        await this.resumeCalls(held);
        throw new InvalidStateError('The call is no longer waiting.');
      }
      this.concurrentAccept = call;
      try {
        call.accept(options);
      } catch (error) {
        await this.resumeCalls(held);
        throw error;
      } finally {
        this.concurrentAccept = undefined;
      }
      return controlValue(call);
    });
  }

  /**
   * Makes the given open call the active one: every other open call is put
   * on hold and isolated, and this call is resumed if it was held. A call
   * already active with no other active call is a no-op. Requires the
   * `swap` capability; unsupported transports report unsupported.
   */
  async swapCall(call: Call): Promise<CallControlResult> {
    this.throwIfDestroyed();
    const capability = this.capabilities.swap;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot carry more than one call.');
    }

    this.requireCallOfDevice(call);
    if (!callIsOpen(call)) {
      throw new InvalidStateError('Only an open call can be swapped to.');
    }

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      if (!this.callsList.has(call) || !callIsOpen(call)) {
        throw new InvalidStateError('The call is no longer open.');
      }
      return this.swapWithinTurn(call);
    });
  }

  /**
   * Moves the device's microphone and playback from one open call to
   * another, holding and isolating the source and resuming the target.
   * Requires the `mediaHandoff` capability; unsupported transports report
   * unsupported and leave both calls as they were.
   */
  async handoffMedia(from: Call, to: Call): Promise<CallControlResult> {
    this.throwIfDestroyed();
    const capability = this.capabilities.mediaHandoff;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot move call audio between calls.');
    }

    if (from === to) {
      throw new InvalidArgumentError('A media handoff needs two different calls.');
    }
    this.requireCallOfDevice(from);
    this.requireCallOfDevice(to);
    if (!callIsOpen(from) || !callIsOpen(to)) {
      throw new InvalidStateError('Both calls must be open for a media handoff.');
    }

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      if (!this.callsList.has(from) || !this.callsList.has(to) || !callIsOpen(from) || !callIsOpen(to)) {
        throw new InvalidStateError('A call ended before the media handoff.');
      }
      return this.swapWithinTurn(to);
    });
  }

  /**
   * Starts a consultation: holds the given open call (and any other active
   * call), then places another outgoing call. The consultation call is kept
   * with its original so cancelConsult() can end it and resume the original.
   * When this rejects, the calls that were held are resumed; a consultation
   * that fails after it was returned leaves them on hold. Requires the
   * `consult` capability; unsupported transports report unsupported.
   */
  async consult(call: Call, options: ConnectOptions = {}): Promise<CallControlResult<Call>> {
    this.throwIfDestroyed();
    const capability = this.capabilities.consult;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot carry more than one call.');
    }

    this.requireCallOfDevice(call);
    if (!callIsOpen(call)) {
      throw new InvalidStateError('Only an open call can be put into a consultation.');
    }
    const params = paramsOf(options);

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      if (!this.callsList.has(call) || !callIsOpen(call)) {
        throw new InvalidStateError('The call is no longer open.');
      }
      this.throwIfCallIsSettingUp();
      const held = await this.holdActiveCalls();
      if (!callIsOpen(call)) {
        await this.resumeCalls(held);
        throw new InvalidStateError('The call is no longer open.');
      }
      if (!call.isOnHold()) {
        try {
          await call.hold(true);
          held.push(call);
        } catch (error) {
          await this.resumeCalls(held);
          throw error;
        }
      }
      const media = await this.placeAfterHold(held, options, params);
      const consultCall = this.exposeOutgoing(media);
      this.consultCalls.set(consultCall, call);
      return controlValue(consultCall);
    });
  }

  /**
   * Ends a consultation call and resumes its original call if it is still
   * open. If the original ended meanwhile — for example on a remote hangup
   * — the consultation is ended and the result is still ok. Requires the
   * `cancelConsult` capability; unsupported transports report unsupported
   * and leave both calls as they were.
   */
  async cancelConsult(consultCall: Call): Promise<CallControlResult> {
    this.throwIfDestroyed();
    const capability = this.capabilities.cancelConsult;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot carry more than one call.');
    }

    if (!this.consultCalls.has(consultCall)) {
      throw new InvalidStateError('The call is not a consultation call.');
    }

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      const original = this.consultCalls.get(consultCall);
      if (original === undefined) {
        throw new InvalidStateError('The consultation has already been cancelled.');
      }
      this.consultCalls.delete(consultCall);
      consultCall.disconnect();
      if (!this.callsList.has(original) || original.status() === 'closed') {
        return controlOk();
      }
      if (!callIsOpen(original)) {
        return controlOk();
      }
      return this.swapWithinTurn(original);
    });
  }

  /**
   * Completes an attended transfer of a consultation. Following a far-end
   * REFER is supported by the SIP transport, but initiating consult-transfer
   * completion remains application-coordinated, so this reports unsupported
   * with the reason and changes nothing.
   */
  async completeConsultTransfer(consultCall: Call): Promise<CallControlResult> {
    this.throwIfDestroyed();
    void consultCall;
    const capability = this.capabilities.completeTransfer;
    return controlUnsupported(capability.reason ?? 'Call transfer is not supported.');
  }

  /**
   * Merges separate calls into a three-way conversation. That needs a
   * platform bridge the SDK does not control, so this always reports
   * unsupported with the reason and changes nothing.
   */
  async startThreeWay(first: Call, second?: Call): Promise<CallControlResult> {
    this.throwIfDestroyed();
    void first;
    void second;
    const capability = this.capabilities.threeWay;
    return controlUnsupported(capability.reason ?? 'Three-way mixing is not supported.');
  }

  /**
   * Hands an open call from this device to another Device of the same
   * identity, using the call's reconnect token. The source call's audio is
   * isolated while the target takes over, and restored if the target fails
   * before the call opens; the target call is returned once it is open.
   * Requires the `deviceHandoff` capability on both devices.
   */
  async handoffCall(call: Call, target: Device): Promise<CallControlResult<Call>> {
    this.throwIfDestroyed();
    const capability = this.capabilities.deviceHandoff;
    if (!capability.supported) {
      return controlUnsupported(capability.reason ?? 'This transport cannot hand a call to another device.');
    }

    if (!(target instanceof Device)) {
      throw new InvalidArgumentError('handoffCall requires another Device.');
    }
    if (target === this) {
      throw new InvalidArgumentError('A call cannot be handed off to the device that holds it.');
    }
    if (target.stateValue === 'destroyed') {
      throw new InvalidStateError('The target device has been destroyed.');
    }
    const targetCapability = target.capabilities.deviceHandoff;
    if (!targetCapability.supported) {
      return controlUnsupported(targetCapability.reason ?? 'The target device cannot take over a call.');
    }
    this.requireCallOfDevice(call);
    if (!callIsOpen(call)) {
      throw new InvalidStateError('Only an open call can be handed off.');
    }
    if (!call.connectToken) {
      throw new InvalidStateError('The call has no reconnect token to hand off.');
    }

    return this.inControlTurn(async () => {
      this.throwIfDestroyed();
      if (target.stateValue === 'destroyed') {
        throw new InvalidStateError('The target device has been destroyed.');
      }
      if (!this.callsList.has(call) || !callIsOpen(call)) {
        throw new InvalidStateError('The call is no longer open.');
      }
      const token = call.connectToken;
      if (!token) {
        throw new InvalidStateError('The call has no reconnect token to hand off.');
      }
      const media = callTransport(call);
      media?.isolateAudio?.(true);
      const restore = (): void => {
        if (call.status() !== 'closed') {
          media?.isolateAudio?.(false);
        }
      };
      let handedOff: Call;
      try {
        handedOff = await target.connect({ connectToken: token });
      } catch (error) {
        restore();
        throw error;
      }
      try {
        await this.awaitCallOpen(handedOff);
      } catch (error) {
        restore();
        throw error;
      }
      return controlValue(handedOff);
    });
  }

  // --- the additive multi-call controls ---

  private inControlTurn<T>(action: () => Promise<T>): Promise<T> {
    const run = this.controlChain.then(action);
    // Without its result, which would hold the last call for as long as the device.
    const done = (): void => undefined;
    this.controlChain = run.then(done, done);
    return run;
  }

  private requireCallOfDevice(call: Call): void {
    if (!this.callsList.has(call)) {
      throw new InvalidArgumentError('The call is not one of this device.');
    }
  }

  private throwIfCallIsSettingUp(): void {
    if (this.placingCalls > 0) {
      throw new InvalidStateError('A Call is already being set up');
    }
    if ([...this.callsList].some((call) => call.status() === 'connecting' || call.status() === 'ringing')) {
      throw new InvalidStateError('Another call is still being set up');
    }
  }

  /** Places one outgoing call, releasing the input on failure and counting the setup. */
  private async placeCallTransport(options: ConnectOptions, params: Record<string, string>): Promise<TransportCall> {
    this.placingCalls += 1;
    try {
      return await this.transport.connect(params, options);
    } catch (error) {
      // No Call was made, so none will end: the microphone it opened goes
      // now. The release asks whether the device is idle in its own turn,
      // after placingCalls is cleared below.
      this.releaseCallInput();
      throw error;
    } finally {
      this.placingCalls -= 1;
    }
  }

  /** Places an additional call after holds succeeded, resuming the held calls if setup fails. */
  private async placeAfterHold(held: readonly Call[], options: ConnectOptions, params: Record<string, string>): Promise<TransportCall> {
    let media: TransportCall;
    try {
      media = await this.placeCallTransport(options, params);
    } catch (error) {
      await this.resumeCalls(held);
      throw error;
    }
    try {
      this.throwIfDestroyed();
    } catch (error) {
      media.disconnect();
      await this.resumeCalls(held);
      throw error;
    }
    return media;
  }

  /** Tracks an outgoing call already set up; no pending incoming call is ignored. */
  private exposeOutgoing(media: TransportCall): Call {
    if (!this.connected) {
      this.onConnected();
    }
    return this.trackCall(media, 'OUTGOING');
  }

  /** Holds every open call that is not held and not except; rolls back on failure. */
  private async holdActiveCalls(except?: Call): Promise<Call[]> {
    const held: Call[] = [];
    for (const call of [...this.callsList]) {
      if (call === except || !callIsOpen(call) || call.isOnHold()) {
        continue;
      }
      try {
        await call.hold(true);
      } catch (error) {
        if (call.status() === 'closed') {
          continue;
        }
        await this.resumeCalls(held);
        throw error;
      }
      if (call.status() !== 'closed') {
        held.push(call);
      }
    }
    return held;
  }

  /** Best-effort resume of calls a failed control held, in reverse order. */
  private async resumeCalls(calls: readonly Call[]): Promise<void> {
    for (const call of [...calls].reverse()) {
      if (!callIsOpen(call) || !call.isOnHold()) {
        continue;
      }
      try {
        await call.hold(false);
      } catch (error) {
        this.log.warn(`Could not resume a call after a failed control: ${asVoiceMLError(error).message}`);
      }
    }
  }

  /** Holds all other active calls and makes the target active; assumes the control turn. */
  private async swapWithinTurn(call: Call): Promise<CallControlResult> {
    if (!this.callsList.has(call) || !callIsOpen(call)) {
      throw new InvalidStateError('The call is no longer open.');
    }
    const held = await this.holdActiveCalls(call);
    if (call.status() === 'closed') {
      await this.resumeCalls(held);
      throw new InvalidStateError('The call is no longer open.');
    }
    if (call.isOnHold()) {
      try {
        await call.hold(false);
      } catch (error) {
        await this.resumeCalls(held);
        throw error;
      }
    }
    return controlOk();
  }

  /** Waits for a handed-off call to open, or rejects if it ends first. */
  private awaitCallOpen(call: Call): Promise<void> {
    if (call.status() === 'open') {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let lastError: VoiceMLError | undefined;
      const cleanup = (): void => {
        call.off('accept', onAccept);
        call.off('disconnect', onDisconnect);
        call.off('error', onError);
      };
      const onAccept = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: VoiceMLError): void => {
        lastError = error;
      };
      const ended = (): void => {
        cleanup();
        reject(lastError ?? new InvalidStateError('The call ended before the handoff completed.'));
      };
      // A call whose own media failed raises the reason right after its
      // disconnect: it is listened for until then.
      const onDisconnect = (): void => queueMicrotask(ended);
      call.once('accept', onAccept);
      call.on('error', onError);
      call.once('disconnect', onDisconnect);
      if (call.status() === 'open') {
        cleanup();
        resolve();
      } else if (call.status() === 'closed') {
        ended();
      }
    });
  }

  /**
   * Ends every call the device is on.
   */
  disconnectAll(): void {
    runAll(...this.calls.map((call) => () => call.disconnect()));
  }

  /**
   * Destroys the device. Incoming calls that were not answered are
   * declined, every call is ended, the registration is given up, and
   * `destroyed` is raised. Then every listener is removed. The device can
   * neither place nor take calls afterwards.
   */
  destroy(): void {
    try {
      this.tearDown(false);
    } finally {
      detachLogger(this.log);
    }
  }

  private tearDown(pageClosing: boolean): void {
    if (this.stateValue === 'destroyed') {
      return;
    }

    // All of it, whatever a listener throws on the way.
    runAll(
      ...this.calls.map((call) => () => call.reject()),
      () => this.disconnectAll(),
      () => {
        this.stopExpiryTimer();
        this.disarmCloseProtection();
        this.unwatchPage();
      },
      () => {
        if (this.stateValue === 'registering' || this.stateValue === 'registered') {
          this.setState('unregistered');
        }
      },
      () => {
        this.audio?.destroy();
        this.meeting.destroy();
        this.messages.destroy();
        this.blf.destroy();
        this.voicemail.destroy();
        this.presence.destroy();
        // The transport lets its subscriptions go in its own closing, while it
        // still has a connection; the manager then stops asking again.
        this.transport.destroy({ pageClosing });
        this.subscriptions.release();
      },
      () => this.setState('destroyed'),
      () => {
        this.sounds.destroy();
        this.callsList.clear();
        this.arriving.clear();
        this.removeAllListeners();
      },
    );
  }

  /**
   * Replaces the token, for one about to expire. Do it before or after a
   * call rather than during one: the change can cost a moment of audio. The
   * token the device has already changes nothing.
   *
   * A token that cannot be read raises `error`, and the device goes on with
   * the one it has. One for another identity makes the device that one: a
   * registered device is unregistered and registered anew, once its calls
   * are over.
   *
   * Throws if the device is destroyed, or the token is not a string.
   */
  updateToken(token: string): void {
    if (this.stateValue === 'destroyed') {
      throw new InvalidStateError('Attempt to "updateToken" when device is in state "destroyed".');
    }

    if (typeof token !== 'string') {
      throw new InvalidArgumentError(INVALID_TOKEN_MESSAGE);
    }

    const previous = this.tokenValue;
    if (token !== previous) {
      this.tokenValue = token;
      try {
        this.transport.updateToken(token);
      } catch (error) {
        this.tokenValue = previous;
        // Not from inside this method: it is the platform that finds the
        // fault, and its answer comes later.
        queueMicrotask(() => {
          if (!this.inState('destroyed')) {
            detached(() => this.emit('error', asVoiceMLError(error, ErrorCode.AccessTokenInvalidVoice)));
          }
        });
        return;
      }
    }

    if (this.connected) {
      this.startExpiryTimer();
    }
  }

  /**
   * Updates the device's options without recreating it. Only the options
   * supplied are changed; omitted options keep their current values.
   *
   * Throws if the device is destroyed, and before changing anything if a
   * `fileInputStream` is given that the transport cannot take.
   */
  updateOptions(options: UpdateDeviceOptions = {}): void {
    if (this.stateValue === 'destroyed') {
      throw new InvalidStateError('Attempt to "updateOptions" when device is in state "destroyed".');
    }

    const { fileInputStream } = options;
    this.checkFileInputStream(fileInputStream);
    this.updateMaxSubscriptions(options.maxSubscriptions);

    if (options.allowIncomingWhileBusy !== undefined) {
      this.options.allowIncomingWhileBusy = options.allowIncomingWhileBusy === true;
    }

    if (options.logLevel !== undefined) {
      detachLogger(this.log);
      this.log.setLevel(parseLogLevel(options.logLevel));
    }

    if (options.tokenRefreshMs !== undefined) {
      this.options.tokenRefreshMs = refreshLead(options.tokenRefreshMs);
    }

    if (options.closeProtection !== undefined) {
      this.setCloseProtection(options.closeProtection);
    }

    if (options.sounds !== undefined) {
      this.sounds.use(options.sounds);
    }

    if (options.disableAudioContextSounds !== undefined) {
      this.sounds.setAudioContextDisabled(options.disableAudioContextSounds);
    }

    this.forwardTransportOptions(options);

    if (fileInputStream !== undefined) {
      this.useFileInputStream(fileInputStream);
    }
  }

  /** Validates and stores a new subscription cap before other options change. */
  private updateMaxSubscriptions(given: number | undefined): void {
    if (given !== undefined) {
      this.options.maxSubscriptions = subscriptionLimit(given);
      this.subscriptions.limit(this.options.maxSubscriptions);
    }
  }

  /** Refuses, before anything changes, a fileInputStream that cannot be used. */
  private checkFileInputStream(stream: MediaStream | undefined): void {
    if (stream === undefined) {
      return;
    }

    if (!isMediaStream(stream)) {
      throw new InvalidArgumentError('fileInputStream must be a MediaStream.');
    }

    if (typeof this.transport.useInputStream !== 'function') {
      throw new NotSupportedError('This transport cannot take a fileInputStream: it has no useInputStream.');
    }
  }

  /**
   * Hands a new fileInputStream to the transport: the calls in progress
   * change over to clones of it, all of them or none, and later calls take
   * clones too. A failure leaves the input as it was and is the device's
   * `error`, since updateOptions has returned by then.
   */
  private useFileInputStream(stream: MediaStream): void {
    // In turn with device.audio's own input changes: a setInputDevice asked
    // for before lands before it.
    const change = (): Promise<void> => this.transport.useInputStream!(Promise.resolve(stream));
    (this.audio ? inInputTurn(this.audio, change) : change()).catch((error: unknown) => {
      if (this.inState('destroyed')) {
        return;
      }

      const failure = asVoiceMLError(error, ErrorCode.MediaConnectionFailed);
      detached(() => this.emit('error', failure));
    });
  }

  /** The options of later calls that are the transport's to change. */
  private forwardTransportOptions(options: UpdateDeviceOptions): void {
    const { appName, appVersion, codecPreferences, dscp, edge, maxAverageBitrate, maxCallSignalingTimeoutMs, reportEdgeHint } = options;
    const hasAppName = Object.prototype.hasOwnProperty.call(options, 'appName');
    const hasAppVersion = Object.prototype.hasOwnProperty.call(options, 'appVersion');
    const changes: TransportUpdateOptions = { codecPreferences, dscp, edge, maxAverageBitrate, maxCallSignalingTimeoutMs, reportEdgeHint };
    if (hasAppName) changes.appName = appName;
    if (hasAppVersion) changes.appVersion = appVersion;
    if (Object.values(changes).some((value) => value !== undefined) || hasAppName || hasAppVersion) {
      this.transport.updateOptions?.(changes);
    }
  }

  private createAudio(fileInput: boolean): AudioHelper | null {
    const devices = this.mediaRuntime.devices;
    const { transport } = this;
    if (
      typeof devices?.enumerateDevices !== 'function' || !transport.useInput ||
      (!transport.useOutput && !transport.useOutputs)
    ) {
      return null;
    }

    const helper = new AudioHelper(devices, this.audioSink(transport, fileInput), (message) => this.log.warn(message));
    // The calls learn the helper's remote processing through the transport.
    if (transport instanceof SipTransport) {
      transport.remoteStreamProcessor = (stream) => helper.processRemoteStream(stream);
      transport.localInputOpener = () => helper.openCallInput();
    }
    return helper;
  }

  /** What the audio helper asks of the transport, in the Device's wiring. */
  private audioSink(transport: Transport, fileInput: boolean): AudioSink {
    return {
      // A transport that cannot hold a stream was not given it.
      fileInput: fileInput && transport.useInputStream !== undefined,
      useInput: (constraints) => transport.useInput!(constraints),
      useOutput: async (deviceIds) => {
        await playOn(transport, deviceIds);
        this.sounds.useSpeakers(deviceIds);
      },
      useRingtoneDevices: (deviceIds) => this.sounds.useRingtoneDevices(deviceIds),
      useInputStream: transport.useInputStream
        ? (acquisition, constraints) => transport.useInputStream!(acquisition, constraints)
        : undefined,
      clearInput: transport.clearInput ? (constraints) => transport.clearInput!(constraints) : undefined,
      busy: () => this.isBusy,
      rerouteRemote: transport.rerouteRemote ? () => transport.rerouteRemote!() : undefined,
    };
  }

  private throwIfDestroyed(): void {
    if (this.stateValue === 'destroyed') {
      throw new InvalidStateError('Device has been destroyed.');
    }
  }

  // Whether the device is in one of these states. A guard through this
  // method does not narrow the type of the state at the call site, which
  // matters after an await: the state can have changed by then, and a
  // direct comparison would be judged against what it was before.
  private inState(...states: DeviceStateName[]): boolean {
    return states.includes(this.stateValue);
  }

  /** Lets the audio helper release the microphone the calls opened, once the device has no call. */
  private releaseCallInput(): void {
    this.audio?.releaseCallInput(() => !this.isBusy && this.placingCalls === 0);
  }

  /** Keeps the audio helper's mute state and the system microphone indicator in step with the calls. */
  private syncAudioMute(): void {
    this.audio?.syncCallMute(this.calls.some((call) => call.isMuted()));
  }

  private activeCall(): Call | undefined {
    return this.calls.find((call) => call.status() !== 'pending');
  }

  private setState(state: DeviceStateName): void {
    if (state === this.stateValue) {
      return;
    }

    this.stateValue = state;
    this.log.debug(`State change: ${state}`);
    this.emit(state);
  }

  // --- what the transport reports, and what it means for the device ---

  private onConnected(): void {
    if (this.stateValue !== 'destroyed') {
      this.connected = true;
      this.startExpiryTimer();
    }
  }

  private onRegistering(): void {
    if (this.stateValue === 'unregistered') {
      this.setState('registering');
    }
  }

  private onRegistered(): void {
    if (this.stateValue === 'destroyed') {
      return;
    }

    if (!this.connected) {
      this.onConnected();
    }
    this.identityValue = this.transport.identity ?? this.identityOf(this.tokenValue);
    this.setState('registered');
  }

  // The registration is gone, whether the connection dropped or the
  // platform ended it. The device is unregistered until the transport
  // registers it again, which it does on its own.
  private onUnregistered(): void {
    if (this.stateValue === 'destroyed') {
      return;
    }

    this.setState('unregistered');
  }

  private onTransportError(error: VoiceMLError): void {
    if (this.stateValue === 'destroyed') {
      return;
    }
    // An expired token ends the registration for good: nothing the
    // transport retries can succeed until a new token is given, so the
    // expiry notice is not left to fire at a token already gone.
    if (error.code === ErrorCode.AccessTokenExpired || error.code === ErrorCode.AccessTokenExpiredVoice) {
      this.stopExpiryTimer();
    }

    this.emit('error', error);
  }

  private onIncoming(media: TransportCall): void {
    if (this.stateValue === 'destroyed') {
      media.ignore();

      return;
    }

    const busy = this.activeCall() !== undefined;
    if (busy && !this.options.allowIncomingWhileBusy) {
      this.log.info('Device busy; ignoring incoming call');
      media.ignore();

      return;
    }

    const call = this.trackCall(media, 'INCOMING');
    this.arriving.add(call);
    // No ringtone during a call.
    if (this.audio?.incoming() && !busy) {
      this.sounds.play('incoming');
    }
    this.emit('incoming', call);
  }

  // A call that ended unanswered takes the ringtone with it only when no
  // other call is arriving: the others still ring for it.
  private forget(ended: Call): void {
    this.callsList.delete(ended);
    this.syncAudioMute();
    // The processed remote stream of the ended call belongs to it alone:
    // what the calls that remain do not play is released.
    this.audio?.retainRemoteStreams(this.calls.map((call) => call.getRemoteStream()));
    // The microphone the calls opened through the local processor goes
    // once no call is left.
    this.releaseCallInput();
    if (this.arriving.delete(ended) && this.arriving.size === 0) {
      this.sounds.stop('incoming');
    }
  }

  private trackCall(media: TransportCall, direction: Call['direction']): Call {
    const replaceOthers = (accepted: Call): void => {
      // answerWaiting() has already held the other calls and answers this
      // one without replacing them.
      if (this.concurrentAccept === accepted) {
        return;
      }
      runAll(...this.calls.filter((other) => other !== accepted).map((other) => () => other.disconnect()));
    };
    const status = direction === 'INCOMING' ? 'pending' : 'connecting';
    const call: Call = new Call(media, direction, status, (ended) => this.forget(ended), replaceOthers, {
      ended: () => {
        if (this.audio?.disconnect()) {
          this.sounds.play('disconnect');
        }
      },
      ignored: () => this.sounds.stop('incoming'),
      accepted: () => {
        // A browser names the devices once the page may use the microphone.
        void this.audio?.refresh();
        if (direction === 'INCOMING') {
          this.arriving.delete(call);
          // A call taken stops the ringtone at once, however many are still
          // arriving — one ignored does too, and only a call that ends
          // unanswered rings on for the others. The device does all three; the
          // parity rows record it.
          this.sounds.stop('incoming');
        } else if (this.audio?.outgoing()) {
          this.sounds.play('outgoing');
        }
      },
      muted: () => this.syncAudioMute(),
      failed: (error) => {
        if (TOKEN_FAULTS.has(error.code)) {
          detached(() => this.emit('error', error, call));
        }
      },
      digits: (digits) => this.sounds.playDigits(digits),
    });

    this.callsList.add(call);
    return call;
  }

  // --- the token's expiry ---

  private identityOf(token: string): string | null {
    const identity = decodeToken(token)?.grants?.identity;
    return isClientIdentity(identity) ? identity : null;
  }

  // The notice that the token in use will expire, as the SDK counts it:
  // from a connection to the platform, with every later one and every token
  // given meanwhile starting it anew, and with the lead set at that time. It
  // goes on without the registration, and while the connection is down.
  private startExpiryTimer(): void {
    this.stopExpiryTimer();

    const now = Date.now();
    const left = tokenLifetimeLeft(this.tokenValue, now);
    if (left === null || left <= 0) {
      return;
    }

    const { token, at } = this.lastNotice;
    const remaining = Math.max(
      left - this.options.tokenRefreshMs,
      token === this.tokenValue ? at + REPEATED_NOTICE_MS - now : 0,
      0,
    );
    const maxDelay = 0x7fffffff;

    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      if (remaining > maxDelay) {
        this.startExpiryTimer();
        return;
      }
      this.lastNotice = { token: this.tokenValue, at: Date.now() };
      this.emit('tokenWillExpire', this);
    }, Math.min(remaining, maxDelay));
  }

  private stopExpiryTimer(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }

  // --- leaving the page on a call ---

  private setCloseProtection(protection: boolean | string | undefined): void {
    this.disarmCloseProtection();
    if (protection) {
      this.armCloseProtection(typeof protection === 'string' ? protection : DEFAULT_CLOSE_PROTECTION_MESSAGE);
    }
  }

  private armCloseProtection(message: string): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }

    this.onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!this.activeCall()) {
        return;
      }

      event.preventDefault();
      event.returnValue = message;
    };

    window.addEventListener('beforeunload', this.onBeforeUnload);
  }

  private disarmCloseProtection(): void {
    if (this.onBeforeUnload && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('beforeunload', this.onBeforeUnload);
      this.onBeforeUnload = undefined;
    }
  }

  // --- leaving the page ---

  // Closing or navigating away from the page ends the device: the call
  // gets its BYE and the registration its un-REGISTER before the socket
  // closes, so that neither outlives the page. A page that enters the
  // back/forward cache with no call, one that rings included, may come back.
  // Its device closes the connection, which would keep the page out of the
  // cache, and registers again when the page is shown.
  private watchPage(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }

    this.onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted && this.callsList.size === 0 && this.placingCalls === 0) {
        this.suspend();
      } else {
        this.tearDown(true);
      }
    };
    this.onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        this.resume();
      }
    };
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
  }

  private unwatchPage(): void {
    if (this.onPageHide && this.onPageShow && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('pageshow', this.onPageShow);
      this.onPageHide = undefined;
      this.onPageShow = undefined;
    }
  }

  private suspend(): void {
    const { transport } = this;
    if (this.suspended || !transport.suspend || !transport.resume) {
      return;
    }

    this.suspended = true;
    this.expiryNoticeDue = this.expiryTimer !== undefined;
    this.stopExpiryTimer();
    transport.suspend();
    if (this.inState('registering', 'registered')) {
      this.setState('unregistered');
    }
  }

  private resume(): void {
    if (!this.suspended) {
      return;
    }

    this.suspended = false;
    if (this.expiryNoticeDue) {
      this.startExpiryTimer();
    }
    if (this.transport.resume?.() && this.inState('unregistered')) {
      this.log.debug('The page is back from the cache: registering again');
      this.register().catch((error: unknown) => this.log.warn(`Could not register again: ${asVoiceMLError(error).message}`));
    }
  }
}
