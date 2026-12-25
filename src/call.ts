// Call: a call to or from the platform, as the application holds it.
//
// A Call is never constructed by the application. One placed with
// device.connect() is returned by it; an arriving one is passed to the
// device's `incoming` event.
//
// The Call holds the rules of a call's life: which status follows which,
// what each method does in each status, and which event announces each
// change. The transport underneath reports what happens on the wire
// (ringing, answered, ended) and carries the media; it does not decide
// what those mean. Every rule here is the behaviour of a compatible Call.

import type { VoiceMLError } from './errors.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, asVoiceMLError, isMicrophoneError } from './errors.js';
import { PublicEmitter, detached, runAll } from './emitter.js';
import { voiceEventSid } from './sid.js';
import type { TransportCall, TransportCallEnd } from './transport.js';
import { encodeConnectToken } from './connect-token.js';
import { CallDirection, CallStatus } from './types.js';
import type { AcceptOptions, CallMessage, CallSample, CallerInfo, Codec, FeedbackIssue, FeedbackScore, FeedbackScoreInput, RejectOptions, WarningData } from './types.js';

/**
 * What a call tells its device, apart from the events: an application that
 * removes the listeners of a call removes its own, and not the device's. Each
 * comes before the listeners of its event.
 */
export interface CallHooks {
  /** Its media is up for the first time. */
  accepted(): void;
  /** It was muted or unmuted. */
  muted(): void;
  /** It has an error to raise. */
  failed(error: VoiceMLError): void;
  /** It ended, and was neither cancelled nor declined. */
  ended(): void;
  /** It was ignored. */
  ignored(): void;
  /** These digits are sent. */
  digits(digits: string): void;
}

/** Why an incoming call that was not answered here was taken back. */
export interface CallCancel {
  /** Another device of the same identity answered the call. */
  answeredElsewhere: boolean;
}

/**
 * The events a Call raises.
 */
export interface CallEvents {
  /** An incoming call was accepted, or the media of an outgoing call is set up. */
  accept: (call: Call) => void;
  /** The element playing the remote audio was created. */
  audio: (audio: HTMLAudioElement) => void;
  /**
   * An incoming call this device had not answered was taken back. The
   * caller gave up, or another device of the same identity answered it:
   * `answeredElsewhere` tells the two apart, so that a call somebody took
   * is not counted as missed.
   */
  cancel: (cancel: CallCancel) => void;
  /** The media of the call is disconnected. */
  disconnect: (call: Call) => void;
  /** The call failed, in a way that may or may not end it. */
  error: (error: VoiceMLError) => void;
  /** A message arrived from the application. */
  messageReceived: (message: CallMessage) => void;
  /** A message reached the platform. */
  messageSent: (message: CallMessage) => void;
  /** The audio this device sends was muted or unmuted. */
  mute: (isMuted: boolean, call: Call) => void;
  /** The signalling and the media are both back. The status is `open` once the listeners have run. */
  reconnected: () => void;
  /**
   * The signalling (53001) or the media (53405) was lost and is being
   * restored. Raised for each of the two, and again for each attempt to
   * reopen the signalling connection that fails.
   */
  reconnecting: (error: VoiceMLError) => void;
  /** An incoming call was declined from this device. */
  reject: () => void;
  /**
   * The callee is being notified of the call. Raised for every notification
   * received while the call is connecting or ringing.
   */
  ringing: (hasEarlyMedia: boolean) => void;
  /** A sample of the call's media: once a second while it is open. */
  sample: (sample: CallSample) => void;
  /**
   * The input and output volumes: about twenty times a second from when the
   * remote media arrives — early media included.
   */
  volume: (inputVolume: number, outputVolume: number) => void;
  /**
   * A quality measure crossed a threshold, or the ICE connectivity was
   * lost. The warning of a lost connectivity carries no data.
   */
  warning: (warningName: string, warningData?: WarningData | undefined) => void;
  /**
   * A quality measure is back within its threshold, or the ICE connectivity
   * is back. The clearing of a quality warning carries `null` as its second
   * argument; the clearing of a lost connectivity carries none.
   */
  'warning-cleared': (warningName: string, warningData?: WarningData | null) => void;
}

// The statuses a call can be ended from. A pending call is declined or
// ignored instead, and a closed call is already over.
const CAN_DISCONNECT: readonly CallStatus[] = ['connecting', 'ringing', 'open', 'reconnecting'];

// The transport of each Call, for the Device's internal media handoff and
// take-over controls. Not exported from the package entry.
const callTransports = new WeakMap<Call, TransportCall>();

/** The media seam behind a Call, for the Device's own controls. */
export function callTransport(call: Call): TransportCall | undefined {
  return callTransports.get(call);
}

// Whether what ended a call was its media, here, and not the far side.
// The SDK closes a call whose media failed and then says why. What the
// far side ended a call with is told first.
function isMediaFailure(error: VoiceMLError | undefined): boolean {
  return error !== undefined && (isMicrophoneError(error) || error.code === ErrorCode.MediaConnectionFailed);
}

export class Call extends PublicEmitter<CallEvents> {
  /** The statuses a call passes through. */
  static readonly State = CallStatus;

  /** The ways a call can go. */
  static readonly CallDirection = CallDirection;

  /** The codecs a call can settle on. */
  static readonly Codec = { Opus: 'opus', PCMU: 'pcmu' } as const;

  /** The media failures of a call. */
  static readonly MediaFailure = {
    ConnectionDisconnected: 'ConnectionDisconnected',
    ConnectionFailed: 'ConnectionFailed',
    IceGatheringFailed: 'IceGatheringFailed',
    LowBytes: 'LowBytes',
  } as const;

  /** Why ICE gathering failed. */
  static readonly IceGatheringFailureReason = { None: 'none', Timeout: 'timeout' } as const;

  /** The issues a call can be rated for. */
  static readonly FeedbackIssue = {
    AudioLatency: 'audio-latency',
    ChoppyAudio: 'choppy-audio',
    DroppedCall: 'dropped-call',
    Echo: 'echo',
    NoisyCall: 'noisy-call',
    OneWayAudio: 'one-way-audio',
  } as const;

  /** The scores and their reverse mappings. */
  static readonly FeedbackScore = {
    1: 'One', 2: 'Two', 3: 'Three', 4: 'Four', 5: 'Five',
    One: 1, Two: 2, Three: 3, Four: 4, Five: 5,
  } as const;

  /** One placed from this device, or one placed to it. */
  readonly direction: CallDirection;

  private readonly media: TransportCall;
  private statusValue: CallStatus;
  private codecValue: Codec | undefined;
  private wasConnected = false;

  constructor(
    media: TransportCall,
    direction: CallDirection,
    status: CallStatus,
    private onClose?: (call: Call) => void,
    private beforeAccept?: (call: Call) => void,
    private readonly hooks?: CallHooks,
  ) {
    super();

    this.media = media;
    callTransports.set(this, media);
    this.direction = direction;
    this.statusValue = status;
    this.codecValue = media.codec;

    media.on('ringing', (hasEarlyMedia) => this.onRinging(hasEarlyMedia));
    media.on('open', () => this.onOpen());
    media.on('closed', (end) => this.onRemoteEnd(end));
    media.on('error', (error) => this.relay('error', error));
    media.on('reconnecting', (error) => this.onReconnecting(error));
    media.on('reconnected', () => this.onReconnected());
    media.on('sample', (sample) => this.onSample(sample));
    media.on('volume', (inputVolume, outputVolume) => this.relay('volume', inputVolume, outputVolume));
    // The arguments pass through exactly as the transport raised them:
    // the documented shapes are in them — (name, data) for a quality
    // warning, (name, null) for its clearing, and (name) alone for the lost
    // ICE connectivity and its clearing.
    media.on('warning', (...args) => this.relay('warning', ...args));
    media.on('warningCleared', (...args) => this.relay('warning-cleared', ...args));
    media.on('audio', (audio) => this.relay('audio', audio));
    media.on('messageReceived', (message) => this.relay('messageReceived', message));
  }

  /**
   * Raises event with args, and reports whether any listener ran. Unlike the
   * device's, an `error` that nobody listens for is dropped and not thrown.
   */
  override emit<K extends keyof CallEvents>(event: K, ...args: Parameters<CallEvents[K]>): boolean {
    if (event === 'error') {
      this.hooks?.failed(args[0] as VoiceMLError);
      if (this.listenerCount(event) === 0) {
        return false;
      }
    }

    return super.emit(event, ...args);
  }

  /**
   * The status of the call: pending, connecting, ringing, open,
   * reconnecting or closed.
   */
  status(): CallStatus {
    return this.statusValue;
  }

  /**
   * Accepts an incoming call and sets its media up. Nothing happens unless
   * the call is pending. `accept` is raised when the media is up; if it
   * cannot be set up, `error` is raised with the reason and the call ends.
   * The options are for the media of this call alone.
   */
  accept(options?: AcceptOptions): void {
    if (this.statusValue !== 'pending') {
      return;
    }

    this.statusValue = 'connecting';
    // It ends the call there was, and a listener of that one may throw.
    runAll(
      () => this.beforeAccept?.(this),
      () => this.openMedia(options),
    );
  }

  // Not if the call was ended meanwhile, by a listener of the one before it.
  private openMedia(options?: AcceptOptions): void {
    if (this.statusValue === 'connecting') {
      this.media.accept(options).catch((error: unknown) => detached(() => this.onAcceptFailed(error)));
    }
  }

  /**
   * Declines an incoming call, and tells the caller. `reject` is raised.
   * Nothing happens unless the call is pending.
   *
   * A bare `reject()` answers 600 Busy Everywhere, which the platform relays
   * to the caller at once; a 4xx is held until every branch of a forked call
   * has finished. The optional `statusCode` — a VoiceML addition — lets the
   * application say why it declined: 486 when it is busy, 603 when it
   * declines, 503 when it cannot take the call. Any other value throws
   * `InvalidArgumentError`.
   */
  reject(options?: RejectOptions): void {
    const statusCode = options?.statusCode;
    if (statusCode !== undefined && statusCode !== 486 && statusCode !== 603 && statusCode !== 503) {
      throw new InvalidArgumentError('The status code of reject() must be 486, 603 or 503.');
    }

    if (this.statusValue !== 'pending') {
      return;
    }

    this.media.reject(options);
    this.close();
    this.emit('reject');
  }

  private close(): void {
    this.statusValue = 'closed';
    this.onClose?.(this);
    this.onClose = undefined;
    this.beforeAccept = undefined;
  }

  /**
   * Stops an incoming call from ringing here, without telling the caller,
   * who keeps hearing ringing until another device answers or the call
   * times out. Nothing happens unless the call is pending. No event is
   * raised: as far as the caller knows, nothing changed.
   */
  ignore(): void {
    if (this.statusValue !== 'pending') {
      return;
    }

    this.media.ignore();
    this.close();
    this.hooks?.ignored();
  }

  /**
   * Ends the call. `disconnect` is raised. Nothing happens once the call
   * is over, or while an incoming call is still pending.
   */
  disconnect(): void {
    if (!CAN_DISCONNECT.includes(this.statusValue)) {
      return;
    }

    this.media.disconnect();
    this.close();
    this.hooks?.ended();
    this.emit('disconnect', this);
  }

  /**
   * Mutes or unmutes the audio this device sends: muted when not told
   * otherwise. `mute` is raised when the state changed, and only then.
   */
  mute(shouldMute = true): void {
    if (this.statusValue === 'closed') {
      return;
    }

    const wasMuted = this.media.isMuted();

    this.media.mute(shouldMute);

    const isMuted = this.media.isMuted();

    if (wasMuted !== isMuted) {
      this.hooks?.muted();
      this.emit('mute', isMuted, this);
    }
  }

  /**
   * Puts the call on hold, or takes it off: the audio this device sends
   * stops while the call is held, and the far side may hear what the
   * platform plays for a held call. Resolves once the platform accepted
   * the change; rejects when it refused it or the call cannot be held.
   * A hold that is already in force, or already off, resolves at once.
   * A VoiceML extension.
   */
  hold(onHold = true): Promise<void> {
    if (this.statusValue === 'closed') {
      return Promise.reject(new InvalidStateError('The call is over.'));
    }
    return this.media.hold(onHold);
  }

  /** Whether the call is on hold. */
  isOnHold(): boolean {
    return this.media.isOnHold();
  }

  /**
   * Whether the audio this device sends is muted.
   */
  isMuted(): boolean {
    return this.media.isMuted();
  }

  /**
   * Reports call-quality feedback. No score means the user declined. Invalid
   * values throw at once; publication failures are logged by the transport and
   * do not reject this Promise.
   */
  postFeedback(score?: FeedbackScore | null, issue?: FeedbackIssue | null): Promise<void> {
    if (score === undefined || score === null) {
      return this.publishFeedback(null, null);
    }

    if (!(Object.values(Call.FeedbackScore) as unknown[]).includes(score)) {
      throw new InvalidArgumentError(`Feedback score must be one of: ${Object.values(Call.FeedbackScore)}`);
    }

    if (issue !== undefined && issue !== null && !Object.values(Call.FeedbackIssue).includes(issue)) {
      throw new InvalidArgumentError(`Feedback issue must be one of: ${Object.values(Call.FeedbackIssue)}`);
    }

    return this.publishFeedback(score, issue);
  }

  private publishFeedback(score: FeedbackScoreInput | null, issue: FeedbackIssue | null | undefined): Promise<void> {
    try {
      return Promise.resolve(this.media.postFeedback?.(score, issue, this.direction)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  /**
   * Sends digits as DTMF tones: 0 to 9, *, #, and w for a pause of half a
   * second. A digit outside these throws. Each is heard here as well, as a
   * short tone. The SDK raises no event for digits that arrive in the audio.
   * A tone that cannot be sent is reported with `error`.
   */
  sendDigits(digits: string): void {
    if (/[^0-9*#w]/.test(digits)) {
      throw new InvalidArgumentError('Illegal character passed into sendDigits');
    }

    if (this.statusValue !== 'closed') {
      this.hooks?.digits(digits);
    }
    void this.send((media) => media.sendDigits(digits));
  }

  /**
   * Sends a message to the application and returns its voiceEventSid at once.
   * `messageSent` is raised once the platform took it, with the message as
   * given (content, contentType, messageType) and its voiceEventSid;
   * `error` is raised if it could not be sent.
   *
   * Throws if the message has no content or no message type, if the call
   * is over, or if it has no CallSid yet: an outgoing call has none until
   * the platform has it.
   */
  sendMessage(message: CallMessage): string {
    const { content, messageType } = message;

    if (content === undefined || content === null) {
      throw new InvalidArgumentError('`content` is empty');
    }

    if (typeof messageType !== 'string') {
      throw new InvalidArgumentError('`messageType` must be a string.');
    }

    if (messageType.length === 0) {
      throw new InvalidArgumentError('`messageType` must be a non-empty string.');
    }

    if (this.statusValue === 'closed') {
      throw new InvalidStateError('Could not send CallMessage; Signaling channel is disconnected');
    }

    if (this.media.parameters.CallSid === undefined) {
      throw new InvalidStateError('Could not send CallMessage; Call has no CallSid');
    }

    // messageSent repeats exactly these four fields as the
    // application gave them: an absent `contentType` stays undefined there.
    // Only the wire defaults it. It is not
    // checked: it travels inside the JSON body of the SIP MESSAGE, never in a
    // header, so any value is safe on the wire.
    const sid = voiceEventSid();
    const sent: CallMessage = { content, contentType: message.contentType, messageType, voiceEventSid: sid };
    const wire: CallMessage = {
      ...sent,
      contentType: sent.contentType === undefined ? 'application/json' : sent.contentType,
    };

    void this.send(
      (media) => media.sendMessage(wire),
      () => this.emit('messageSent', sent),
    );

    return sid;
  }

  /**
   * The audio and video this device captures, once there is any.
   */
  getLocalStream(): MediaStream | undefined {
    return this.media.getLocalStream();
  }

  /**
   * The audio and video this device receives, once there is any.
   */
  getRemoteStream(): MediaStream | undefined {
    return this.media.getRemoteStream();
  }

  /**
   * The client-minted temporary outbound connection identifier, where the
   * transport supplies one. It remains stable as the call is recovered.
   */
  get outboundConnectionId(): string | undefined {
    return this.media.outboundConnectionId;
  }

  /**
   * The parameters the platform sent with the call. For an incoming call:
   * From, CallSid, To, AccountSid. For an outgoing call: CallSid and
   * AccountSid, once the platform has the call. Who was called is what was
   * given to connect(), in customParameters.
   */
  get parameters(): Record<string, string> {
    return { ...this.media.parameters };
  }

  /**
   * The parameters passed to device.connect(), or those the application
   * attached to an incoming call.
   */
  get customParameters(): Map<string, string> {
    return new Map(this.media.customParameters);
  }

  /**
   * The codec the media settled on: for example "opus", "pcmu", "pcma" or
   * "g729". Empty until it has.
   */
  get codec(): Codec {
    return this.codecValue ?? this.media.codec ?? '';
  }

  /**
   * Whether the caller's identity was verified, when the call carries the
   * verification. Null when it carries none.
   */
  get callerInfo(): CallerInfo | null {
    return this.media.callerInfo;
  }

  /**
   * The call's peer connection, where the media has one. A preflight test
   * reads the ICE statistics of the call through it. An extension the base
   * Call does not have.
   */
  getPeerConnection(): RTCPeerConnection | undefined {
    return this.media.getPeerConnection?.();
  }

  /**
   * The token another Device's connect() takes this call over with: the
   * manual reconnect the platform supports. The envelope is the exact
   * composition - btoa(encodeURIComponent(JSON.stringify({customParameters,
   * parameters, signalingReconnectToken}))) - carrying this call's own
   * parameters, its custom parameters, and the reconnect credential the
   * platform delivered with it or minted at its answer. undefined when the
   * call has no credential or no CallSid.
   */
  get connectToken(): string | undefined {
    return encodeConnectToken(this.media);
  }

  /**
   * Replaces the audio this device sends with the stream given, once the
   * call's media is up. The fake microphone input of a preflight test uses
   * it. An extension the base Call does not have.
   */
  async setLocalStream(stream: MediaStream): Promise<void> {
    await this.media.setLocalStream?.(stream);
  }

  // --- what the transport reports, and what it means for the call ---
  //
  // A closed call raises nothing more: whatever the wire says about a call
  // that is over is not news of the call.

  // Passes an event of the transport on as it is.
  private relay<K extends keyof CallEvents>(event: K, ...args: Parameters<CallEvents[K]>): void {
    if (this.statusValue === 'closed') {
      return;
    }

    this.emit(event, ...args);
  }

  // Ringing counts only while the call is being set up: once it is open, a
  // late ringing from the far side is nothing new. While it is connecting or
  // ringing, every notification is raised, including a repeated early-media
  // notification.
  private onRinging(hasEarlyMedia: boolean): void {
    if (this.statusValue !== 'connecting' && this.statusValue !== 'ringing') {
      return;
    }

    this.statusValue = 'ringing';
    this.emit('ringing', hasEarlyMedia);
  }

  // The media is up: the call is open. `accept` is raised for the first
  // time only, so that a call that reconnected does not announce itself
  // accepted again.
  private onOpen(): void {
    if (this.statusValue === 'open' || this.statusValue === 'closed') {
      return;
    }

    // An incoming Call starts with the offer's codec. Replace it with the
    // answer's negotiated codec before the application sees `accept`.
    this.codecValue = this.media.codec;
    this.statusValue = 'open';

    if (!this.wasConnected) {
      this.wasConnected = true;
      this.hooks?.accepted();
      this.emit('accept', this);
    }
  }

  // The far side ended the call. A call that was cancelled was never
  // answered here, so it is not disconnected: `cancel` alone is raised. A
  // call that was answered is disconnected, after the error that ended it
  // when there was one — except the media failing here for good, marked as
  // such or known by its code, which disconnects first and tells after, as
  // the media-disconnect order does.
  private onRemoteEnd(end: TransportCallEnd): void {
    if (this.statusValue === 'closed') {
      return;
    }

    if (end.cause === 'cancel') {
      this.close();
      this.emit('cancel', { answeredElsewhere: end.answeredElsewhere === true });

      return;
    }

    this.fail(end.error, end.localMediaFailure === true || isMediaFailure(end.error));
  }

  // Ends the call, for a reason when there is one, which is told before the
  // end or after it. The call is over by the time this returns, whatever a
  // listener throws.
  private fail(error: VoiceMLError | undefined, endFirst: boolean): void {
    const tell = (): void => void (error && this.emit('error', error));
    const end = (): void => {
      // A listener of the error may have ended it already.
      if (this.statusValue !== 'closed') {
        this.close();
        this.hooks?.ended();
        this.emit('disconnect', this);
      }
    };

    if (endFirst) {
      runAll(end, tell);
    } else {
      runAll(tell, end);
    }
  }

  // The media could not be set up for an accepted call: the reason is
  // reported and the call ends.
  private onAcceptFailed(error: unknown): void {
    if (this.statusValue === 'closed') {
      return;
    }

    this.fail(asVoiceMLError(error), true);
  }

  private onReconnecting(error: VoiceMLError): void {
    if (this.statusValue !== 'open' && this.statusValue !== 'reconnecting') {
      return;
    }

    this.statusValue = 'reconnecting';
    this.emit('reconnecting', error);
  }

  private onReconnected(): void {
    if (this.statusValue !== 'reconnecting') {
      return;
    }

    // A call is open after its listeners have run, not before. One of
    // them may have ended it.
    runAll(
      () => this.emit('reconnected'),
      () => {
        if (this.status() === 'reconnecting') {
          this.statusValue = 'open';
        }
      },
    );
  }

  private onSample(sample: CallSample): void {
    if (this.statusValue === 'closed') {
      return;
    }

    if (sample.codecName !== '') {
      this.codecValue = sample.codecName;
    }
    this.emit('sample', sample);
  }

  // Keeps a transport send's promise inside the SDK. Completion and failure
  // are events, never a promise the application has to handle. As with the
  // signalling listeners removed on disconnect, a closed call has no
  // late completion to report.
  private async send(operation: (media: TransportCall) => Promise<void>, onSuccess?: () => void): Promise<void> {
    if (this.statusValue === 'closed') {
      return;
    }

    try {
      await operation(this.media);
    } catch (error) {
      if (this.status() !== 'closed') {
        detached(() => this.emit('error', asVoiceMLError(error)));
      }
      return;
    }

    if (onSuccess && this.status() !== 'closed') {
      detached(onSuccess);
    }
  }
}
