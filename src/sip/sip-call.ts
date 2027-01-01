// A single SIP call over sip.js 0.21.2, meeting the TransportCall seam.
//
// Wraps either an outgoing sip.js Inviter or an incoming sip.js Invitation.
// The class translates SIP protocol events (180/183 ringing, 200 OK open,
// CANCEL, BYE, 4xx/5xx/6xx failure, in-dialog MESSAGE, DTMF via RFC 4733
// with SIP INFO fallback) into TransportCallEvents. All higher-level state
// machine rules remain in Call.

import type {
  Core,
  Invitation,
  Inviter,
  Message,
  Referral,
  Session,
  SessionDescriptionHandler,
  SessionDescriptionHandlerModifier,
  SessionDescriptionHandlerOptions,
  SessionInviteOptions,
  URI,
} from 'sip.js' with { 'resolution-mode': 'import' };
import { Emitter } from '../emitter.js';
import { ClientRejectionError, ErrorCode, InvalidStateError, asCaptureError, asVoiceMLError, isMicrophoneError, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import type { TransportCall, TransportCallEnd, TransportCallEvents } from '../transport.js';
import type { AcceptOptions, CallDirection, CallMessage, CallerInfo, Codec, FeedbackIssue, FeedbackScoreInput, RejectOptions, WarningData } from '../types.js';
import { MediaMonitor, insightsWarning } from '../media/monitor.js';
import { MediaRuntime } from '../media/runtime.js';
import type { MetricsSample } from '../endpoint-events.js';
import type { ConnectTokenEnvelope } from '../connect-token.js';
import { outboundConnectionId } from '../sid.js';
import { isClientIdentity } from '../token.js';
import { mapSipResponseError, requireMembers } from './auth.js';
import { InitialInput } from './initial-input.js';
import { PlaybackError, startPlayback } from './playback.js';

const SIP_STATE = {
  Initial: 'Initial',
  Establishing: 'Establishing',
  Established: 'Established',
  Terminated: 'Terminated',
} as const;

/** How many quality samples one metrics-sample event carries. */
const METRICS_BATCH_SIZE = 10;

/**
 * The SIP response a decline is answered with, by status. A bare `reject()`
 * answers 600 Busy Everywhere, which the platform relays at once even while
 * other branches of a forked call are still ringing; a 4xx waits for every
 * branch to finish. The application may choose one instead: 486 when the
 * client is busy, 603 when it declines, 503 when it cannot take the call.
 * The status is chosen by the application; the phrase is fixed.
 */
const REJECT_RESPONSES = {
  486: { statusCode: 486, reasonPhrase: 'Busy Here' },
  600: { statusCode: 600, reasonPhrase: 'Busy Everywhere' },
  603: { statusCode: 603, reasonPhrase: 'Decline' },
  503: { statusCode: 503, reasonPhrase: 'Service Unavailable' },
} as const;

/** How long one ICE restart offer may go before the retry loop takes over. */
const ICE_RESTART_TIMEOUT_MS = 10_000;
/**
 * How long a media reconnection may run, from its first `reconnecting`,
 * before the call ends: the backoff budget's maximum, checked at the end
 * of every ICE cycle.
 */
const MEDIA_RECONNECT_BUDGET_MS = 30_000;
/** The ICE gathering timeout. */
const ICE_GATHERING_TIMEOUT_MS = 15_000;
/** The backoff config for media reconnect retries. */
const MEDIA_BACKOFF = { min: 1, factor: 1.1, jitter: 0.5, max: 30_000 } as const;
/**
 * The warnings that say the media has actually stopped: the low-bytes
 * trigger, which is what turns a disconnected ICE connectivity into an
 * ICE restart.
 */
const LOW_BYTES_WARNINGS = ['low-bytes-received', 'low-bytes-sent'];

/**
 * The retry delay: `min * factor^attempts`, moved by up to half of itself
 * either way by the jitter, and capped.
 */
function mediaBackoffMs(attempts: number): number {
  let ms = MEDIA_BACKOFF.min * Math.pow(MEDIA_BACKOFF.factor, attempts);
  const rand = Math.random();
  const deviation = Math.floor(rand * MEDIA_BACKOFF.jitter * ms);
  ms = (Math.floor(rand * 10) & 1) === 0 ? ms - deviation : ms + deviation;
  return Math.min(ms, MEDIA_BACKOFF.max) | 0;
}

/**
 * The states the one deduplicated media path counts, `completed` read as
 * `connected`; anything else is nothing the path acts on.
 */
function trackedMediaState(state: string): 'connected' | 'disconnected' | 'failed' | undefined {
  const mapped = state === 'completed' ? 'connected' : state;
  return mapped === 'connected' || mapped === 'disconnected' || mapped === 'failed' ? mapped : undefined;
}

/**
 * Whether the completion of an ICE restart can be observed, which the SDK
 * grants only to Chrome: the other browsers do not update their connection
 * states after a restart, so it treats a failure on them as final rather
 * than retry what it cannot see finish. Where there is no browser at all —
 * a test rig — the states are as honest as Chrome's.
 */
function canObserveIceRestart(): boolean {
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
  if (typeof ua !== 'string' || !ua.includes('Mozilla')) {
    return true;
  }
  return /Chrome\/|CriOS|HeadlessChrome|Electron/.test(ua) && !ua.includes('OPR') && !ua.includes('Edge');
}

/** How long a request may go without an answer of any kind. */
const ANSWER_TIMEOUT_MS = 10_000;
const PARAMS_HEADER_NAME = 'X-VoiceML-Params';

/** The INVITE header a manual reconnect's credential rides: the platform's
 * delivery, its replies, and the reconnect INVITE itself. */
export const RECONNECT_HEADER = 'X-VoiceML-Reconnect';
/** Asks the edge to ring the client the INVITE names, not to run the application. */
export const DIRECT_HEADER = 'X-VoiceML-Direct';
const PARAM_HEADER_PREFIX = 'X-VoiceML-Param-';
const TWILIO_PARAM_PREFIX = 'X-Twilio-Param-';

/**
 * Subset of sip.js Web.SessionDescriptionHandler that exposes WebRTC streams
 * and the peer connection. Checked structurally so tests can inject a light
 * in-memory SessionDescriptionHandler without a browser DOM.
 */
interface MediaCapableSdh extends SessionDescriptionHandler {
  readonly localMediaStream?: MediaStream;
  readonly remoteMediaStream?: MediaStream;
  readonly peerConnection?: RTCPeerConnection;
  setLocalMediaStream?(stream: MediaStream): Promise<void>;
}

interface VideoCapableSdh extends MediaCapableSdh {
  readonly localMediaStream: MediaStream;
  readonly peerConnection: RTCPeerConnection;
  setLocalMediaStream(stream: MediaStream): Promise<void>;
}

export interface SipCallMediaConfig {
  readonly codecModifier: SessionDescriptionHandlerModifier;
  readonly runtime?: MediaRuntime | undefined;
  /** How a call that starts now captures. */
  readonly sdhOptions: () => SessionDescriptionHandlerOptions;
  /** Settles when the input selection in progress is over, successfully or not. */
  readonly pendingSelection?: () => Promise<void>;
  /** The speakers to play on, all of them at once. An empty list is the default one. */
  readonly outputDeviceIds: () => readonly string[];
  readonly dtmfPauseMs: number;
  /** Rebinds discovery to the principal in force when the INVITE actually starts. */
  readonly beginDiscovery?: () => void;
  /** Learns the EndpointEvents URL from authenticated call setup metadata. */
  readonly discoverEvents?: (url: string) => void;
  /** Learns the actual edge/home from authenticated call setup metadata. */
  readonly discoverRoute?: (message: { getHeader(name: string): string | undefined }) => void;
  /** Publishes feedback with this call's metadata. */
  readonly postFeedback?: (score: FeedbackScoreInput | null, issue: FeedbackIssue | null | undefined, direction: CallDirection, call: SipTransportCall) => Promise<void>;
  /** Whether the call marks its audio as high priority on the network (the `dscp` option, on by default). */
  readonly dscp?: () => boolean;
  /** Runs the call's remote stream through the helper's remote processor, when one is set. */
  readonly processRemote?: (stream: MediaStream) => Promise<MediaStream>;
  /** Publishes a batch of quality samples with this call's metadata. */
  readonly postMetrics?: (samples: MetricsSample[], direction: CallDirection, call: SipTransportCall) => Promise<void>;
  /** Publishes one call-quality event with this call's metadata. */
  readonly postQualityEvent?: (level: 'INFO' | 'WARN', group: string, name: string, payload: Record<string, unknown>, direction: CallDirection, call: SipTransportCall) => Promise<void>;
}

/** A microphone that was opened for a call and is not in use yet. */
export interface OpenedInput {
  /** Sends it in place of the one in use, which is closed. One that cannot be sent is closed instead. */
  use(): Promise<void>;
  /** Closes it. */
  discard(): void;
}

/**
 * Encodes application `connect({ params })` values into a single JSON
 * `X-VoiceML-Params` SIP extension header carried on the outgoing INVITE.
 * Using a JSON header preserves case-sensitive parameter names across SIP
 * parsers (which lowercase header names) and prevents header-line injection
 * because JSON escapes CR/LF control characters.
 */
export function encodeParamHeaders(params: Record<string, string>): string[] {
  // Treat every parameter name, including __proto__, as a data key.
  const clean: Record<string, string> = Object.create(null);
  let hasAny = false;
  for (const [key, value] of Object.entries(params)) {
    if (!key) {
      continue;
    }
    clean[key] = String(value);
    hasAny = true;
  }
  if (!hasAny) {
    return [];
  }
  const serialized = JSON.stringify(clean).replace(/[\r\n]/g, '');
  return [`${PARAMS_HEADER_NAME}: ${serialized}`];
}

function readHeader(
  source: { getHeader(name: string): string | undefined },
  name: string,
): string | undefined {
  const value = source.getHeader(name);
  return value && value.length > 0 ? value : undefined;
}

/** The object a JSON text holds, or undefined for anything else. */
function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The parameters of the headers that carry one each, with the name as the header has it. */
function readParamHeaders(headers: Record<string, Array<{ raw: string }>>): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, [first]] of Object.entries(headers)) {
    const prefix = [PARAM_HEADER_PREFIX, TWILIO_PARAM_PREFIX].find((each) => name.toLowerCase().startsWith(each.toLowerCase()));
    const key = prefix === undefined ? '' : name.slice(prefix.length);
    if (first && key.length > 0) {
      result.set(key, first.raw);
    }
  }
  return result;
}

export function extractCustomParameters(headers: Record<string, Array<{ raw: string }>>): Map<string, string> {
  const result = readParamHeaders(headers);
  const json = Object.entries(headers).find(([name]) => name.toLowerCase() === PARAMS_HEADER_NAME.toLowerCase());

  // A malformed X-VoiceML-Params header leaves the parameters of the others.
  for (const [key, value] of Object.entries(parseObject(json?.[1][0]?.raw ?? '') ?? {})) {
    if (key.length > 0 && value !== undefined && value !== null) {
      result.set(key, String(value));
    }
  }

  return result;
}

// The headers the platform names a call with, on every INVITE to a client.
// They are the platform's, as on a call to any SIP endpoint.
const CALL_SID_HEADER = 'X-Twilio-CallSid';
const ACCOUNT_SID_HEADER = 'X-Twilio-AccountSid';
const VERSTAT_HEADER = 'X-Twilio-VerStat';
const CLIENT_FROM_HEADER = 'X-VoiceML-From';
const ENDPOINT_EVENTS_HEADER = 'X-VoiceML-Endpoint-Events';

/**
 * Without a public client identity, an all-digit SIP user looks like a number.
 */
function partyOf(user: string): string {
  return /^\+?\d+$/.test(user) || user === 'anonymous' ? user : `client:${user}`;
}

/** Who is calling: the client the platform names, or the SIP user. */
function callerOf(req: Invitation['request']): string | undefined {
  const publicFrom = readHeader(req, CLIENT_FROM_HEADER);
  if (publicFrom?.startsWith('client:') && isClientIdentity(publicFrom.slice('client:'.length))) {
    return publicFrom;
  }

  const user = req.from?.uri?.user;
  return user ? partyOf(user) : undefined;
}

/**
 * A SIP From display name, sanitized for display only: control characters,
 * quotes and backslashes are dropped, whitespace is collapsed, at most 64
 * code points are kept, and one-character names are ignored. It never
 * replaces or changes the caller identity in From.
 */
function incomingDisplayName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const printable = Array.from(raw).filter(character => {
    const code = character.codePointAt(0)!;
    return code > 31 && code !== 127 && character !== '"' && character !== '\\';
  }).join('');
  const name = Array.from(printable.trim().split(/\s+/).join(' ')).slice(0, 64).join('').trim();
  return Array.from(name).length < 2 ? undefined : name;
}

function extractIncomingParameters(invitation: Invitation): Record<string, string> {
  const req = invitation.request;
  const params: Record<string, string> = {};

  const caller = callerOf(req);
  if (caller) {
    params.From = caller;
  }

  const displayName = caller === 'anonymous' ? undefined : incomingDisplayName(req.from?.displayName);
  if (displayName) {
    params.DisplayName = displayName;
  }

  // The call came to this client, so its user is an identity, digits or not.
  const toUser = req.to?.uri?.user;
  if (toUser) {
    params.To = `client:${toUser}`;
  }

  readCallHeaders(req, params);

  const stirStatus = readHeader(req, VERSTAT_HEADER);
  if (stirStatus) {
    params.StirStatus = stirStatus;
  }

  return params;
}

// Without its header a call has no CallSid. The SIP Call-ID is not one: an
// application that looked it up would find nothing. A folded or malformed
// value is refused rather than trusted as the platform's identifier.
const CALL_SID = /^CA[0-9a-f]{32}$/i;
const ACCOUNT_SID = /^AC[0-9A-Za-z]{1,64}$/;

function readCallHeaders(
  source: { getHeader(name: string): string | undefined },
  params: Record<string, string>,
): void {
  const callSid = readHeader(source, CALL_SID_HEADER);
  if (callSid && CALL_SID.test(callSid)) {
    params.CallSid = callSid;
  }

  const accountSid = readHeader(source, ACCOUNT_SID_HEADER);
  if (accountSid && ACCOUNT_SID.test(accountSid)) {
    params.AccountSid = accountSid;
  }
}

/** The message a SIP MESSAGE carries: in its envelope, or as it is. */
function readMessage(request: Message['request']): CallMessage {
  const contentType = request.getHeader('Content-Type') ?? 'application/json';
  const voiceEventSid = readHeader(request, 'X-Voice-Event-Sid');
  const envelope = parseObject(request.body ?? '');

  if (!envelope || !('content' in envelope) || typeof envelope.messageType !== 'string') {
    return { content: envelope ?? request.body ?? '', contentType, messageType: 'user-defined-message', voiceEventSid };
  }

  return {
    content: envelope.content,
    contentType: typeof envelope.contentType === 'string' ? envelope.contentType : contentType,
    messageType: envelope.messageType,
    voiceEventSid: typeof envelope.voiceEventSid === 'string' ? envelope.voiceEventSid : voiceEventSid,
  };
}

/** Every audio track a media handler sends: those it captured, and those its connection holds. */
function sentAudio(sdh: MediaCapableSdh | undefined): MediaStreamTrack[] {
  const captured = sdh?.localMediaStream?.getAudioTracks?.() ?? [];
  const senders = sdh?.peerConnection?.getSenders?.() ?? [];
  return [...captured, ...senders.flatMap(({ track }) => (track?.kind === 'audio' ? [track] : []))];
}

/** The sender's parameters, with the transaction-level `priority` Chrome has and the DOM types lack. */
type PrioritySendParameters = RTCRtpSendParameters & { priority?: RTCPriorityType | undefined };

/**
 * Marks the audio a call sends as high priority, the `dscp` marking:
 * `priority` high on the sender's parameters and on every encoding of them,
 * which is how Chrome turns it into the DSCP marking of the media packets.
 */
function markDscpPriority(sdh: MediaCapableSdh | undefined): void {
  for (const sender of sdh?.peerConnection?.getSenders?.() ?? []) {
    markSenderPriority(sender);
  }
}

/** Raises the priority of one sender's parameters, where they can be had. */
function markSenderPriority(sender: RTCRtpSender): void {
  const params = markableParams(sender);
  if (!params) {
    return;
  }
  params.priority = 'high';
  for (const encoding of params.encodings ?? []) {
    encoding.priority = 'high';
    encoding.networkPriority = 'high';
  }
  void Promise.resolve(sender.setParameters(params)).catch(() => undefined);
}

/**
 * The parameters of an audio sender that can be marked, or undefined: a
 * sender of anything else, one without the parameters API — left alone —
 * or one whose parameters have nothing to raise.
 */
function markableParams(sender: RTCRtpSender): PrioritySendParameters | undefined {
  if (sender.track?.kind !== 'audio') {
    return undefined;
  }
  if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
    return undefined;
  }
  const params = sender.getParameters() as PrioritySendParameters;
  return params.priority || params.encodings?.length ? params : undefined;
}

function extractCallerInfo(invitation: Invitation): CallerInfo | null {
  const stirStatus = readHeader(invitation.request, VERSTAT_HEADER);

  // Only full attestation says that the caller may use the number.
  return stirStatus ? { isVerified: stirStatus === 'TN-Validation-Passed-A' } : null;
}

/** The codec of the first audio payload of a description, when it names one. */
export function extractPrimaryCodec(sdp: string | undefined): Codec | undefined {
  if (!sdp) {
    return undefined;
  }

  const lines = sdp.split(/\r?\n/);
  const audioLine = lines.find((line) => line.startsWith('m=audio '));
  if (!audioLine) {
    return undefined;
  }

  const pt = audioLine.split(' ')[3];
  // The far side wrote it: anything but a payload number names no codec, and
  // must not become part of a pattern.
  if (!pt || !/^\d{1,3}$/.test(pt)) {
    return undefined;
  }
  if (pt === '0') {
    return 'pcmu';
  }
  if (pt === '8') {
    return 'pcma';
  }
  if (pt === '18') {
    return 'g729';
  }

  const rtpmap = new RegExp(`^a=rtpmap:${pt}\\s+([^/\\s]+)`, 'i');
  for (const line of lines) {
    const match = rtpmap.exec(line);
    if (match) {
      return match[1].toLowerCase();
    }
  }

  return undefined;
}

/**
 * Whether a CANCEL says that another device answered the call: a Reason of
 * the SIP protocol with cause 200 (RFC 3326), which a proxy that forked the
 * call sends to the branches that lost, as `SIP;cause=200;text="Call
 * completed elsewhere"`. Spaces around the separators are accepted, and a
 * header may list several reasons.
 */
function completedElsewhere(cancel: { request: { getHeaders(name: string): string[] } }): boolean {
  const reasons = cancel.request.getHeaders('reason');

  return reasons.some((value) => value.split(',').some((reason) => /^\s*SIP\s*;(?:.*;)?\s*cause\s*=\s*200\s*(?:;|$)/i.test(reason)));
}

/** How long a hold or camera change waits for an offer already under way. */
const OFFER_TURN_TIMEOUT_MS = 3_000;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Rewrites the direction of every media section of this device's offer,
 * injecting one where the browser left it implicit: an absent direction
 * attribute means sendrecv (RFC 4566), so a section without one would
 * otherwise pass a hold through to the platform unchanged. */
function directionModifier(direction: 'sendonly' | 'sendrecv'): SessionDescriptionHandlerModifier {
  return (description) => {
    // sip.js runs a re-INVITE's modifiers on the far side's answer as well.
    // The direction is this device's offer alone: an answer rewritten to
    // match it is one the browser refuses, and sip.js then ends the call.
    if (description.type !== 'offer' || description.sdp === undefined) {
      return Promise.resolve(description);
    }
    return Promise.resolve({
      ...description,
      sdp: withMediaDirections(description.sdp, direction),
    });
  };
}

/** Every media section of `sdp` carries `a=<direction>`: the section's own
 * direction attribute is rewritten in place, and a section without one gains
 * the line at its end. Lines outside media sections stay untouched. */
function withMediaDirections(sdp: string, direction: string): string {
  const lineBreak = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(lineBreak);
  const out: string[] = [];
  let sectionOpen = false;
  let sectionHasDirection = false;

  const closeSection = () => {
    if (sectionOpen && !sectionHasDirection) {
      out.push(`a=${direction}`);
    }
    sectionOpen = false;
    sectionHasDirection = false;
  };

  for (const line of lines) {
    if (line.startsWith('m=')) {
      closeSection();
      sectionOpen = true;
      out.push(line);
    } else if (/^a=(?:sendonly|recvonly|sendrecv|inactive)$/.test(line)) {
      out.push(`a=${direction}`);
      sectionHasDirection = true;
    } else {
      out.push(line);
    }
  }
  closeSection();

  return out.join(lineBreak);
}

/**
 * Readies a connection for an offer of this device. The answer to a far side
 * that held a call held here leaves the microphone's transceiver inactive,
 * which sip.js would offer as `recvonly`, and so never send again.
 */
function reviveSenders(connection: RTCPeerConnection | undefined): void {
  for (const transceiver of connection?.getTransceivers?.() ?? []) {
    if (transceiver.direction === 'inactive' && transceiver.sender?.track) {
      transceiver.direction = 'sendonly';
    }
  }
}

interface ExtraOutput {
  element: HTMLAudioElement;
  stop: () => void;
  playing: boolean;
}

/** The dialog a far-end transfer replaces, and what the Call said of it. */
interface ReferralHandoff {
  previousSession: Session;
  previousParameters: Record<string, string>;
  previousCodec: Codec | undefined;
  previousReconnect: string | undefined;
  previousOptions: SessionDescriptionHandlerOptions;
}

type ReferralTarget = { user: string; uri: URI; replaces?: string } | { reject: 400 | 403 };

// A Refer-To is followed only to its user at this device's own registration
// domain, exactly as the first INVITE was addressed. A target at any other
// host is refused locally rather than sent to the edge. Its Replaces value
// becomes a header line of the target INVITE once decoded: one that decodes to
// a control character (an encoded CR/LF would start a header line of the far
// end's choosing) or does not decode is refused too, and so is a user with one,
// which the Call would show as its `From`.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function referralTarget(referral: Referral, session: Session): ReferralTarget {
  try {
    const referTo = referral.referTo.uri;
    const user = referTo.user;
    const host = referTo.host;
    const ownHost = session.userAgent.configuration.uri.host;
    if (!user || !host || !ownHost) {
      return { reject: 400 };
    }
    if (host.toLowerCase() !== ownHost.toLowerCase()) {
      return { reject: 403 };
    }
    const encoded = referral.replaces;
    const replaces = encoded ? decodeURIComponent(encoded) : undefined;
    if (CONTROL_CHARACTER.test(user + (replaces ?? ''))) {
      return { reject: 400 };
    }
    const uri = referTo.clone();
    uri.scheme = 'sip';
    uri.host = ownHost;
    uri.port = undefined;
    uri.clearParams();
    uri.clearHeaders();
    return replaces === undefined ? { user, uri } : { user, uri, replaces };
  } catch {
    return { reject: 400 };
  }
}

/**
 * The Referred-By of a target INVITE: the SIP address the REFER names, and
 * nothing else of its header. sip.js hands the header over as raw text, in
 * which a folded or bare line break is still a line break, and writes what it
 * is given as it is: copied, it would start header lines of the far end's
 * choosing. A value with no plain address in front gives no header.
 */
function referredByHeader(value: string | undefined): string[] {
  const uri = /^[^<\p{Cc}]{0,256}<(sips?:[\x21-\x3b\x3d\x3f-\x7e]{1,256})>|^(sips?:[\x21-\x2b\x2d-\x3a\x3d\x40-\x7e]{1,256})/iu.exec(value ?? '');
  return uri ? [`Referred-By: <${uri[1] ?? uri[2]}>`] : [];
}

// sip.js 0.21.2 uses these alone for an offer that meets another transaction.
// Everything else an SDH or WebRTC rejects with is a local media failure.
const OFFER_TRANSACTION_CONFLICTS: ReadonlySet<string> = new Set([
  'Reinvite in progress. Please wait until complete, then try again.',
  'There is an ongoing re-INVITE client transaction.',
  'There is an ongoing re-INVITE server transaction.',
]);

function unusableAnswer(): VoiceMLError {
  return voiceMLError(ErrorCode.MediaConnectionFailed, "The platform's answer could not be applied.");
}

function isOfferTransactionConflict(error: unknown): boolean {
  return error instanceof Error && OFFER_TRANSACTION_CONFLICTS.has(error.message);
}

// Whether this device placed the session. The direction of the call does not
// say: after a far-end transfer an incoming call goes on in a dialog this
// device placed.
function isInviter(session: Session): session is Inviter {
  return typeof (session as Inviter).cancel === 'function';
}

export class SipTransportCall extends Emitter<TransportCallEvents> implements TransportCall {
  readonly parameters: Record<string, string>;
  readonly customParameters: Map<string, string>;
  readonly callerInfo: CallerInfo | null;
  /** Temporary client-minted correlation while a call has no CallSid. */
  readonly outboundConnectionId: string;

  /** Internal transport bookkeeping; invoked when the SIP session is over. */
  onTerminated: (() => void) | undefined;

  /** Set by the transport. A request had no answer in time: the connection may be dead. */
  onUnanswered: (() => void) | undefined;

  /**
   * Set by the transport. Runs a send at once when signalling is up, and
   * reports that it did. Otherwise keeps it for when signalling is back, if
   * that is soon enough for the send to mean anything.
   */
  whenConnected: (send: () => void, termination?: boolean) => boolean = (send) => {
    send();
    return true;
  };

  private readonly outgoing: boolean;
  private session: Session | undefined;
  private readonly mediaConfig: SipCallMediaConfig;
  private readonly runtime: MediaRuntime;
  private readonly initialInput: InitialInput;
  // What this call was started with. It stays the same for its life: sip.js
  // opens the microphone again for an offer whose constraints differ.
  private sdhOptions: SessionDescriptionHandlerOptions;
  /** How the application wants the media of this call, from connect() or accept(). */
  private wanted: AcceptOptions;
  private readonly monitor = new MediaMonitor();
  private codecValue: Codec | undefined;
  private readonly recordAnswerCodec: SessionDescriptionHandlerModifier = (description) => {
    if (description.type === 'answer') {
      const negotiated = extractPrimaryCodec(description.sdp);
      if (negotiated) {
        this.codecValue = negotiated;
      }
    }
    return Promise.resolve(description);
  };
  private muted = false;
  /** The one SDK-owned camera track on this call, while its change settles. */
  private videoTrack: MediaStreamTrack | undefined;
  /** The camera track that was sending when the hold or handoff blanked it. */
  private blankedVideo: MediaStreamTrack | undefined;
  private held = false;
  /** Silenced without signalling while a handoff moves the call elsewhere. */
  private isolated = false;
  private locallyEnded = false;
  private ignored = false;
  /** The SIP response a decline is answered with: 600 unless the application chose another. */
  private rejectStatus: 486 | 603 | 503 | 600 = 600;
  private closedEmitted = false;
  private setupPending = false;
  private readonly observedMediaHandlers = new WeakSet<SessionDescriptionHandler>();
  /** Events an early INVITE answer produced before Device could expose its Call. */
  private heldEvents: Array<() => void> | undefined;
  private eventFlush: ReturnType<typeof setTimeout> | undefined;
  private readonly clientTarget: boolean;
  private openEmitted = false;
  private pendingDisconnect = false;
  /** A REFER being followed, while its replacement INVITE is not answered yet. */
  private referral: ReferralHandoff | undefined;
  /**
   * How the call ended, when the reason is known: how the far side ended it,
   * or a fatal failure of the media here, marked as one.
   */
  private pendingEnd: TransportCallEnd | undefined;
  private reconnectingMedia = false;
  /**
   * The signalling of an established call, kept apart from its media: `lost`
   * without a socket, and `reopened` on a new one until the platform answers
   * for the dialog there.
   */
  private signalling: 'up' | 'lost' | 'reopened' = 'up';
  /** A signalling or media recovery has not raised its one `reconnected` yet. */
  private recoveryPending = false;
  /** Counts the sockets lost: an offer sent on one gets no answer on another. */
  private signallingLosses = 0;
  private signallingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The deadlines watching the requests the platform has not answered. */
  private answerDeadlines = new Set<ReturnType<typeof setTimeout>>();
  /** Whether an offer of ours is unanswered. A dialog has one at a time. */
  private offerPending = false;
  /** Whether a re-INVITE of ours, a hold's included, has no final answer yet. */
  private offerUnanswered = false;
  private iceRestartPending = false;
  /** When the present media reconnection began; the retry budget counts from it. */
  private mediaReconnectStart = 0;
  /** How many restart retries have run; it feeds the backoff. */
  private restartAttempts = 0;
  /**
   * The one media state the browser's two inputs (`connectionState` and
   * `iceConnectionState`) last agreed on, deduplicated: only connected,
   * disconnected and failed count, and a repeat changes nothing.
   */
  private lastMediaState: 'connected' | 'disconnected' | 'failed' | undefined;
  /**
   * Whether the connectivity warning is clear: nothing is waiting to be
   * cleared until a warning is raised on a disconnection, or a
   * reconnection begins — the warning is cleared after a failure that
   * never raised it, too.
   */
  private iceWarningCleared = true;
  /** Whether an offer of ours is being made, and is not sent yet. */
  private makingOffer = false;
  private iceRestartTimer: ReturnType<typeof setTimeout> | undefined;
  private iceRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private iceGatheringTimer: ReturnType<typeof setTimeout> | undefined;
  private hasIceCandidates = false;
  /** A gathering failure that connected media has not resolved yet. */
  private iceGatheringFailed = false;
  private trackedPc: RTCPeerConnection | undefined;
  private onIceStateChange: (() => void) | undefined;
  private onPeerStateChange: (() => void) | undefined;
  private onGatheringChange: (() => void) | undefined;
  private onCandidate: ((event?: RTCPeerConnectionIceEvent) => void) | undefined;
  private onRemoteTrack: (() => void) | undefined;
  /** An outgoing call plays once ringing or the answer has been reported. */
  private playbackAllowed = false;
  private audioElement: HTMLAudioElement | undefined;
  private stopPlayback: (() => void) | undefined;
  /** The extra elements playing the call on the speakers beyond the first. */
  private readonly extraOutputs = new Map<string, ExtraOutput>();
  /** A change counter per device: a stale extra addition is abandoned, not played. */
  private readonly outputVersions = new Map<string, number>();
  /** Extra additions still choosing their sink, by the version that began them: not in `extraOutputs` yet, but removable. */
  private readonly pendingExtras = new Map<string, number>();
  /** The speakers this call's elements are set to. */
  private outputIds: readonly string[] = [];
  /** The media the elements play: what an extra element is given too. */
  private remoteStream: MediaStream | undefined;
  /** What the remote stream is played as: it, or the remote processor's version of it. */
  private remotePlayback: MediaStream | undefined;
  /** Bumped by every reroute: a route that began earlier must not commit after a newer one. */
  private remoteRoute = 0;
  /** Digits and messages that arrived while no dialog could carry them, sent once one can. */
  private readonly pending: Array<{ run: () => Promise<void>; reject: (error: VoiceMLError) => void }> = [];
  private flushing = false;
  /** The latest input volume, for the samples being batched. */
  private latestInputVolume = 0;
  /** The latest output volume, for the samples being batched. */
  private latestOutputVolume = 0;
  /** The quality samples not yet published, sent ten at a time and the rest at the end. */
  private readonly metricSamples: MetricsSample[] = [];

  private constructor(
    outgoing: boolean,
    parameters: Record<string, string>,
    customParameters: Map<string, string>,
    callerInfo: CallerInfo | null,
    mediaConfig: SipCallMediaConfig,
    wanted: AcceptOptions = {},
  ) {
    super();
    this.wanted = wanted;
    this.outgoing = outgoing;
    this.outboundConnectionId = outboundConnectionId();
    this.parameters = parameters;
    this.customParameters = customParameters;
    this.clientTarget = outgoing && /^client:.+/i.test(customParameters.get('To') ?? '');
    this.callerInfo = callerInfo;
    this.mediaConfig = mediaConfig;
    this.runtime = mediaConfig.runtime ?? new MediaRuntime();
    this.initialInput = new InitialInput({
      ended: () => this.hasEnded(),
      constraints: () => this.captureOptions().constraints,
      pendingSelection: () => this.mediaConfig.pendingSelection?.() ?? Promise.resolve(),
      runtime: this.runtime,
    });
    this.sdhOptions = this.captureOptions();

    this.monitor.on('sample', (sample) => {
      const metrics: MetricsSample = {
        ...sample,
        inputVolume: this.latestInputVolume,
        outputVolume: this.latestOutputVolume,
      };
      this.metricSamples.push(metrics);
      if (this.metricSamples.length >= METRICS_BATCH_SIZE) {
        void this.publishMetrics();
      }
      this.emit('sample', sample);
    });
    this.monitor.on('volume', (input, output) => {
      this.latestInputVolume = input;
      this.latestOutputVolume = output;
      this.emit('volume', input, output);
    });
    this.monitor.on('warning', (name, data) => {
      // The low-bytes trigger: a low-bytes warning is the evidence that
      // starts a restart of a disconnected ICE connectivity.
      if (LOW_BYTES_WARNINGS.includes(name)) {
        this.onLowBytesWarning();
      }
      this.publishWarning(data, false);
      this.emit('warning', name, data);
    });
    // The listeners get (name, null) for the clearing of a quality warning:
    // the second argument is the data of a raising, and null of a clearing.
    // The connectivity clear below stays single-argument, as it is.
    this.monitor.on('warningCleared', (name, data) => {
      this.publishWarning(data, true);
      this.emit('warningCleared', name, null);
    });
    // A constant output level is published, never raised on the call.
    this.monitor.on('constantOutput', (_name, data) => this.publishWarning(data, false));
    this.monitor.on('constantOutputCleared', (_name, data) => this.publishWarning(data, true));
    this.monitor.on('error', (error) => this.emit('error', asVoiceMLError(error, ErrorCode.MediaConnectionFailed)));
  }

  /**
   * Holds only the events of an outgoing initial INVITE. A fake or in-process
   * registrar can answer in the same microtask sequence in which invite()
   * resolves; releasing them on the next timer lets Device construct the Call
   * and the application attach its listeners first. Events after that keep
   * their ordinary synchronous delivery.
   */
  override emit<K extends keyof TransportCallEvents>(event: K, ...args: Parameters<TransportCallEvents[K]>): boolean {
    if (this.heldEvents) {
      this.heldEvents.push(() => {
        super.emit(event, ...args);
      });
      return false;
    }

    return super.emit(event, ...args);
  }

  /**
   * Wraps an incoming sip.js Invitation.
   */
  static fromInvitation(invitation: Invitation, mediaConfig: SipCallMediaConfig): SipTransportCall {
    const call = new SipTransportCall(
      false,
      extractIncomingParameters(invitation),
      extractCustomParameters(invitation.request.headers),
      extractCallerInfo(invitation),
      mediaConfig,
    );
    call.codecValue = extractPrimaryCodec(invitation.body);
    const events = readHeader(invitation.request, ENDPOINT_EVENTS_HEADER);
    if (events) mediaConfig.discoverEvents?.(events);
    call.captureReconnect(invitation.request);
    call.attachSession(invitation);
    return call;
  }

  /**
   * Creates an outgoing call holder immediately (before the socket or INVITE
   * finishes starting), then attaches the sip.js Inviter once ready.
   */
  static createOutgoing(
    params: Record<string, string>,
    mediaConfig: SipCallMediaConfig,
    wanted?: AcceptOptions,
  ): SipTransportCall {
    return new SipTransportCall(true, {}, new Map(Object.entries(params)), null, mediaConfig, wanted);
  }

  /** What the application gave for the connection of this call, if anything. */
  get rtcConfiguration(): RTCConfiguration | undefined {
    return this.wanted.rtcConfiguration;
  }

  /** Whether the application asked for a call without its TwiML application. */
  get direct(): boolean {
    return (this.wanted as { direct?: unknown }).direct === true;
  }

  /** How this call captures if it starts now: no constraint for the audio is none of its own. */
  captureOptions(): SessionDescriptionHandlerOptions & { constraints?: MediaStreamConstraints } {
    const usual = this.mediaConfig.sdhOptions();
    const audio = this.wanted.rtcConstraints?.audio;
    return audio === undefined ? usual : { ...usual, constraints: { audio, video: false } };
  }

  /** Identifies the session for the transport's initial media factory. */
  ownsSession(session: Session): boolean {
    return this.session === session;
  }

  /**
   * Whether the call has a SIP session, which belongs to the user agent and
   * the identity it was made with: ringing in either direction, or answered.
   * Without that agent it could neither be answered nor ended. A call that
   * still waits for the connection has none, and can take another identity.
   */
  hasSession(): boolean {
    return this.session !== undefined && String(this.session.state) !== SIP_STATE.Terminated;
  }

  /** Acquires the first microphone under this call's ownership. */
  acquireInitialMedia(
    constraints: MediaStreamConstraints,
    handler: SessionDescriptionHandler,
    held?: () => MediaStream | undefined,
  ): Promise<MediaStream> {
    // The SDK maps every failure of the initial acquisition itself, and
    // only of it: a permission name — or the legacy code 31208 — to
    // 31401, and anything else the microphone refused with to 31402,
    // keeping the browser's error as the original. A failure that arrives
    // after the call has closed never gets here: InitialInput swallows it.
    return this.initialInput.acquire(constraints, handler, held).catch((error: unknown) => {
      throw asCaptureError(error);
    });
  }

  get codec(): Codec | undefined {
    return this.codecValue;
  }

  /** The manual reconnect's redeem string, on the INVITE that presents it. */
  private reconnectValue: string | undefined;

  /** The reconnect credential the platform delivered or minted for this call. */
  private deliveredReconnect: string | undefined;

  /** The manual reconnect this call presents, its redeem string, if any. */
  get reconnect(): string | undefined {
    return this.reconnectValue;
  }

  /** Sets the reconnect the INVITE carries. The transport calls this after
   * the Device validated the connectToken; the INVITE's extra header reads it.
   * The call has the parameters of the one it takes over until the platform
   * names it. */
  setReconnect({ parameters, signalingReconnectToken }: ConnectTokenEnvelope): void {
    this.reconnectValue = `${parameters.CallSid}:${signalingReconnectToken}`;
    Object.assign(this.parameters, parameters);
  }

  /** The reconnect credential the platform delivered with this call: on its
   * incoming INVITE, or minted fresh on the call's answer. Call's
   * connectToken getter reads it. */
  get reconnectToken(): string | undefined {
    return this.deliveredReconnect;
  }

  /** captureReconnect reads setup metadata and the answer's own credential. */
  private captureReconnect(message: { getHeader(name: string): string | undefined }): void {
    this.mediaConfig.discoverRoute?.(message);
    const token = readHeader(message, RECONNECT_HEADER);
    if (token) {
      this.deliveredReconnect = token;
    }
  }

  /**
   * Binds an outgoing sip.js Inviter and sends the initial INVITE.
   * Called by SipTransport once the UserAgent is connected.
   */
  async startOutgoing(inviter: Inviter): Promise<void> {
    if (this.locallyEnded || this.pendingDisconnect) {
      this.locallyEnded = true;
      await inviter.dispose().catch(() => undefined);
      return;
    }

    this.sdhOptions = this.captureOptions();
    this.mediaConfig.beginDiscovery?.();
    this.heldEvents = [];
    this.attachSession(inviter);
    this.setupPending = true;

    let rang = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let heard = false;
    let failed = false;
    const onHeard = (): void => {
      heard = true;
      this.forgetAnswer(deadline);
    };
    // A transfer that was given up leaves its INVITE behind, whose answers (the
    // 487 to its CANCEL at the least) are not this call's any more: each
    // response is taken only while the call has this session.
    try {
      await inviter.invite({
        sessionDescriptionHandlerModifiers: [
          this.mediaConfig.codecModifier,
          this.recordAnswerCodec,
          // A call that is held stays so with the party it is transferred to.
          ...(this.held ? [directionModifier('sendonly')] : []),
        ],
        sessionDescriptionHandlerOptions: this.sdhOptions,
        requestDelegate: {
          // The platform says at once that it has the call.
          onTrying: onHeard,
          onProgress: (response) => {
            onHeard();
            if (this.session !== inviter) {
              return;
            }
            const status = response.message.statusCode ?? 0;
            if (status === 180 || status === 183) {
              rang = true;
              readCallHeaders(response.message, this.parameters);
              this.captureReconnect(response.message);
              const events = readHeader(response.message, ENDPOINT_EVENTS_HEADER);
              if (events) this.mediaConfig.discoverEvents?.(events);
              const hasEarlyMedia = Boolean(response.message.body && response.message.body.length > 0);
              this.emit('ringing', hasEarlyMedia);
              this.playbackAllowed = true;
              if (!this.hasEnded()) {
                this.wireMediaHandlers();
              }
            }
          },
          onAccept: (response) => {
            onHeard();
            if (this.session !== inviter) {
              return;
            }
            // sip.js hands over a 200 whose answer could not be applied too,
            // once it has hung up on it.
            if (String(inviter.state) !== SIP_STATE.Established) {
              this.handleUnusableAccept();
              return;
            }
            readCallHeaders(response.message, this.parameters);
            this.captureReconnect(response.message);
            const events = readHeader(response.message, ENDPOINT_EVENTS_HEADER);
            if (events) this.mediaConfig.discoverEvents?.(events);
            const negotiated = extractPrimaryCodec(response.message.body);
            if (negotiated) {
              this.codecValue = negotiated;
            }
            if (this.referral) {
              this.completeReferral();
            } else {
              this.emitOpen();
            }
          },
          onReject: (response) => {
            onHeard();
            if (this.locallyEnded || this.session !== inviter) {
              return;
            }
            const status = response.message.statusCode ?? 500;
            const code = readHeader(response.message, 'X-Twilio-Error');
            const err = mapSipResponseError(status, response.message.reasonPhrase, code);
            if (this.referral) {
              this.failReferral(err);
              return;
            }
            // reject() sends 600 (or the 4xx the application chose) after
            // ringing. An immediate busy response or an explicit platform
            // error is a signalling failure instead.
            const declined = this.clientTarget && rang && (status === 486 || status === 600) && !code;
            this.pendingEnd = { cause: 'hangup', error: declined ? new ClientRejectionError(err) : err };
            this.emitClosed(this.pendingEnd);
          },
          onRedirect: (response) => {
            onHeard();
            if (this.locallyEnded || this.session !== inviter) {
              return;
            }
            const err = mapSipResponseError(
              response.message.statusCode ?? 302,
              response.message.reasonPhrase,
              readHeader(response.message, 'X-Twilio-Error'),
            );
            if (this.referral) {
              this.failReferral(err);
              return;
            }
            this.pendingEnd = { cause: 'hangup', error: err };
            this.emitClosed(this.pendingEnd);
          },
        },
      });
      if (!heard && !this.hasEnded() && this.session === inviter) {
        deadline = this.expectAnswer((error) => {
          if (this.referral) {
            this.failReferral(error);
          } else if (this.session === inviter) {
            this.fail(error);
          }
        });
      }
    } catch (error) {
      failed = true;
      const failure = this.initialInputFailure(error);
      if (!this.locallyEnded) {
        throw failure;
      }
    } finally {
      this.finishSetup(failed);
      this.eventFlush = setTimeout(() => this.flushEvents(), 0);
    }
  }

  private handleUnusableAccept(): void {
    if (this.referral) {
      this.failReferral(voiceMLError(ErrorCode.MediaConnectionFailed, 'The answer of the transfer target could not be applied.'));
    } else if (!this.hasEnded() && !this.setupPending) {
      this.emitClosed(this.pendingEnd ?? { cause: 'hangup' });
    }
  }

  private initialInputFailure(error: unknown): VoiceMLError {
    const failure = asVoiceMLError(error, ErrorCode.SignalingConnectionError);
    if (!this.referral && !this.locallyEnded && isMicrophoneError(failure)) {
      // sip.js terminates before rejecting invite(). Keep the reason with
      // the termination so a queued close cannot replace it with a bare
      // hangup before the transport reports the failed initial input.
      this.pendingEnd = { cause: 'hangup', error: failure };
    }
    return failure;
  }

  /** Accepts a far-end transfer and adopts its target under this same Call. */
  private followReferral(referral: Referral, session: Session): void {
    const previousSession = this.session;
    const unavailable = [
      this.session !== session,
      this.referral !== undefined,
      this.recoveryPending,
      this.reconnectingMedia,
      this.signalling !== 'up',
      this.offerPending,
      this.makingOffer,
      this.hasEnded(),
      !this.openEmitted,
      !previousSession,
      String(previousSession?.state) !== SIP_STATE.Established,
    ].some(Boolean);
    if (unavailable) {
      void referral.reject({ statusCode: 486 }).catch(() => undefined);
      return;
    }

    const target = referralTarget(referral, session);
    if ('reject' in target) {
      void referral.reject({ statusCode: target.reject }).catch(() => undefined);
      return;
    }

    this.referral = {
      previousSession: previousSession!,
      previousParameters: { ...this.parameters },
      previousCodec: this.codecValue,
      previousReconnect: this.deliveredReconnect,
      previousOptions: this.sdhOptions,
    };
    this.parameters.From = partyOf(target.user);
    this.emit('reconnecting', voiceMLError(ErrorCode.SignalingConnectionError, 'Transfer.'));
    void this.startReferral(referral, session, target);
  }

  private async startReferral(
    referral: Referral,
    session: Session,
    { user: targetUser, uri: targetUri, replaces }: { user: string; uri: URI; replaces?: string },
  ): Promise<void> {
    try {
      // A direct call has no CallSid. Its referral keeps ringing the client the
      // Refer-To names; an application call runs the application with the new
      // target in To, just as the first INVITE did.
      const direct = this.parameters.CallSid === undefined;
      const params = Object.fromEntries(this.customParameters);
      params.To = direct ? partyOf(targetUser) : targetUser;
      const extraHeaders = [
        ...encodeParamHeaders(params),
        `X-VoiceML-Outbound-Connection-Id: ${this.outboundConnectionId}`,
        ...(direct ? [`${DIRECT_HEADER}: true`] : []),
      ];
      if (replaces) {
        extraHeaders.push(`Replaces: ${replaces}`);
      }
      extraHeaders.push(...referredByHeader(referral.referredBy));

      const accepted = referral.accept();
      this.mediaConfig.beginDiscovery?.();
      const inviter = session.userAgent._makeInviter(targetUri, {
        extraHeaders,
        earlyMedia: !direct,
        sessionDescriptionHandlerModifiers: [this.mediaConfig.codecModifier],
        sessionDescriptionHandlerOptions: this.captureOptions(),
      });
      inviter._referred = session;
      session._referral = inviter;
      // startOutgoing attaches the new session before its first await. A BYE of
      // the old dialog that arrives next therefore cannot close this Call.
      const starting = this.startOutgoing(inviter);
      await accepted;
      await starting;
      // invite() resolves once the request is sent. The target's final response
      // completes or rolls back the referral through startOutgoing's delegates.
    } catch (error) {
      this.failReferral(error);
    }
  }

  private completeReferral(): void {
    const handoff = this.referral;
    if (!handoff || this.hasEnded()) {
      return;
    }
    this.referral = undefined;
    this.endSupersededSession(handoff.previousSession);

    // Keep the Call and its initial-input ownership, but replace every piece
    // of remote media with the new dialog's. The original microphone choice
    // and mute state carry over; the old camera track belongs to the old peer.
    this.videoTrack?.stop();
    this.videoTrack = undefined;
    this.monitor.stop();
    this.clearIceRestart();
    this.clearRemoteMedia();

    this.reconnectingMedia = false;
    this.signalling = 'up';
    this.recoveryPending = false;
    this.wireMediaHandlers();
    this.applyMuteToTracks();
    this.startMonitor();
    this.emit('reconnected');
    this.replayMediaState();
    void this.flushPending();
  }

  private failReferral(error: unknown, signallingUp = true): void {
    const handoff = this.referral;
    if (!handoff) {
      return;
    }
    this.referral = undefined;
    // The target may have named its own CallSid while it rang.
    for (const name of Object.keys(this.parameters)) {
      delete this.parameters[name];
    }
    Object.assign(this.parameters, handoff.previousParameters);
    this.codecValue = handoff.previousCodec;
    this.deliveredReconnect = handoff.previousReconnect;
    // The target captured as a call that starts now. An offer in the previous
    // dialog with those constraints would open the microphone again.
    this.sdhOptions = handoff.previousOptions;
    const failure = asVoiceMLError(error, ErrorCode.SignalingConnectionError);

    if (String(handoff.previousSession.state) === SIP_STATE.Established && !this.hasEnded()) {
      const replacement = this.session;
      this.session = handoff.previousSession;
      if (replacement && replacement !== handoff.previousSession) {
        this.endSupersededSession(replacement);
      }
      // The target's media handler took over the watch on the connection and
      // the volumes when it was made: both go back to this dialog's.
      this.wireMediaHandlers();
      this.applyMuteToTracks();
      this.emit('error', failure);
      if (signallingUp) {
        this.emit('reconnected');
        void this.flushPending();
      }
      this.replayMediaState();
      return;
    }
    this.fail(failure);
  }

  /** Acts on what the connection came to while there was no dialog to act in. */
  private replayMediaState(): void {
    this.lastMediaState = undefined;
    this.onIceStateChange?.();
    this.onPeerStateChange?.();
    // The replay may already have cleared a gathering failure or started the
    // restart that carries its recovery; never start a second one.
    if (this.iceGatheringFailed && !this.iceRestartPending) {
      this.onGatheringFailure();
    }
  }

  /** Ends a dialog the public Call no longer owns, without untracking it. */
  private endSupersededSession(session: Session): void {
    this.whenConnected(() => this.sendEndOf(session), true);
    session.sessionDescriptionHandler?.close();
  }

  private flushEvents(): void {
    this.eventFlush = undefined;
    const held = this.heldEvents;
    this.heldEvents = undefined;
    for (const emit of held ?? []) emit();
  }

  private discardEvents(): void {
    clearTimeout(this.eventFlush);
    this.eventFlush = undefined;
    this.heldEvents = undefined;
  }

  private finishSetup(failed = false): void {
    this.setupPending = false;
    if (this.referral) {
      // A referral's final response has its own rollback path: the public Call
      // may return to the previous dialog instead of ending with this INVITE.
      return;
    }
    if (!failed && String(this.session?.state) === SIP_STATE.Terminated && !this.locallyEnded && !this.ignored) {
      this.emitClosed(this.pendingEnd ?? { cause: 'hangup' });
    }
  }

  async accept(options: AcceptOptions = {}): Promise<void> {
    if (!this.session || this.outgoing) {
      throw voiceMLError(ErrorCode.UnknownError, 'Cannot accept: not an incoming SIP invitation.');
    }

    const invitation = this.session as Invitation;
    this.wanted = options;
    // The microphone may have been chosen while the call rang.
    this.sdhOptions = this.captureOptions();
    invitation.sessionDescriptionHandlerOptionsReInvite = this.sdhOptions;
    this.setupPending = true;
    try {
      await invitation.accept({
        sessionDescriptionHandlerModifiers: [this.mediaConfig.codecModifier, this.recordAnswerCodec],
        sessionDescriptionHandlerOptions: this.sdhOptions,
      });
    } catch (error) {
      if (this.hasEnded()) {
        return;
      }
      const failure = asVoiceMLError(error, ErrorCode.MediaConnectionFailed);
      this.pendingEnd = { cause: 'hangup', error: failure };
      // sip.js tells the caller of media that fails, but not when there was no
      // media handler to begin with: the caller would go on hearing ringing.
      if (String(invitation.state) !== SIP_STATE.Terminated) {
        this.disconnect();
      }
      throw failure;
    } finally {
      this.finishSetup();
    }
  }

  /**
   * The transport has no socket, or could not open another. The call is
   * reconnecting at once, whatever its media does, and says so again for
   * each attempt that fails. A call that is not answered yet has no dialog
   * to restore, and is left as it is. A far-end transfer whose target has not
   * answered is given up while the previous dialog is there to go back to:
   * the answer would not find its way to another socket.
   */
  signallingLost(): void {
    if (String(this.referral?.previousSession.state) === SIP_STATE.Established) {
      this.failReferral(voiceMLError(ErrorCode.SignalingConnectionDisconnected), false);
    }
    if (this.hasEnded() || !this.openEmitted || String(this.session?.state) !== SIP_STATE.Established) {
      return;
    }
    this.signalling = 'lost';
    this.recoveryPending = true;
    this.signallingLosses += 1;
    clearTimeout(this.signallingTimer);
    this.emit('reconnecting', voiceMLError(ErrorCode.SignalingConnectionDisconnected));
  }

  /**
   * The transport has a socket again. The platform is asked for the dialog on
   * it with an ordinary offer, which leaves the ICE session as it is: media
   * that is lost has a recovery of its own.
   */
  signallingReopened(): void {
    if (this.signalling === 'lost') {
      this.signalling = 'reopened';
      void this.recoverDialog();
    }
  }

  private async recoverDialog(): Promise<void> {
    const { session } = this;
    // An offer that is under way settles it, or tries again, when it ends.
    if (
      this.signalling !== 'reopened' ||
      this.offerPending ||
      this.hasEnded() ||
      !session ||
      String(session.state) !== SIP_STATE.Established
    ) {
      return;
    }
    const status = await this.sendOffer(session, false);
    if (status === 481 || status === 408) {
      this.failDialogGone(status);
    }
  }

  // Any final answer but a glare shows that the platform has the dialog.
  private settleSignalling(status: number): void {
    if (this.signalling !== 'reopened' || this.hasEnded() || status === 481 || status === 408) {
      return;
    }
    if (status === 491) {
      clearTimeout(this.signallingTimer);
      this.signallingTimer = setTimeout(() => void this.recoverDialog(), this.glareDelay());
      return;
    }
    clearTimeout(this.signallingTimer);
    this.signalling = 'up';
    this.maybeFinishRecovery();
  }

  // Both ends made an offer at once. Each waits a random time, and the one
  // that placed the dialog the longer (RFC 3261, 14.1).
  private glareDelay(): number {
    return this.session && isInviter(this.session) ? 2_100 + Math.random() * 1_900 : Math.random() * 2_000;
  }

  // RFC 3261, 14.1: the call is over, whatever its media does.
  private failDialogGone(status: number): void {
    this.failIceRestart(
      voiceMLError(ErrorCode.MediaConnectionFailed, `The platform no longer has the call (SIP ${status}).`),
    );
  }

  /**
   * Renegotiates an established dialog with a fresh ICE offer. Repeated
   * triggers join the same restart.
   *
   * Media that is lost has until the retry budget runs out to return, or the
   * call ends. A call whose media is connected is not restarted — the SDK
   * never restarts healthy media; what a recovery that is still pending
   * waits for is finished instead.
   */
  restartIce(): Promise<void> {
    if (
      this.iceRestartPending ||
      this.closedEmitted ||
      this.locallyEnded ||
      this.ignored ||
      !this.session ||
      String(this.session.state) !== SIP_STATE.Established
    ) {
      return Promise.resolve();
    }

    if (this.lastMediaState === 'connected') {
      this.finishIceRestart();
      return Promise.resolve();
    }

    if (!this.reconnectingMedia) {
      this.beginMediaReconnect('Restarting ICE');
    }
    return this.attemptIceRestart();
  }

  /**
   * Enters the reconnecting state, when one of its triggers passes: the
   * budget and the backoff both count from here.
   */
  private beginMediaReconnect(message: string): void {
    this.reconnectingMedia = true;
    this.recoveryPending = true;
    this.mediaReconnectStart = Date.now();
    this.restartAttempts = 0;
    this.iceWarningCleared = false;
    this.emit('reconnecting', voiceMLError(ErrorCode.MediaConnectionFailed, message));
  }

  /** One ICE restart attempt: the offer, and the deadline that watches it. */
  private attemptIceRestart(): Promise<void> {
    const { session } = this;
    if (!session || String(session.state) !== SIP_STATE.Established) {
      return Promise.resolve();
    }
    // A failure or signalling recovery supersedes a timer that is running.
    clearTimeout(this.iceRestartTimer);
    this.iceRestartPending = true;
    const deadline = setTimeout(() => {
      if (this.isIceConnected()) {
        this.finishIceRestart();
      } else {
        this.retryOrGiveUp();
      }
    }, ICE_RESTART_TIMEOUT_MS);
    this.iceRestartTimer = deadline;

    // Signalling that is down cannot carry the offer. It is kept: lost media
    // often means a change of network, which takes the socket first. Of
    // several attempts that waited, only the last one is sent.
    let offer = Promise.resolve();
    this.whenConnected(() => {
      if (this.iceRestartTimer === deadline && String(session.state) === SIP_STATE.Established) {
        offer = this.offerIceRestart(session);
      }
    });
    return offer;
  }

  /**
   * The retry: an ICE cycle that ends while a reconnection is running is
   * retried with backoff, until the budget that began at the first
   * `reconnecting` runs out. The call then ends the way it ends when the
   * retries are exceeded — a media disconnect error, code 31003.
   */
  private retryOrGiveUp(): void {
    clearTimeout(this.iceRestartTimer);
    this.iceRestartTimer = undefined;
    if (Date.now() - this.mediaReconnectStart > MEDIA_RECONNECT_BUDGET_MS) {
      this.failIceRestart(
        voiceMLError(ErrorCode.ConnectionTimeout, 'The media did not return: the ICE retries are exhausted.'),
        true,
      );
      return;
    }
    const delay = mediaBackoffMs(this.restartAttempts);
    this.restartAttempts += 1;
    this.iceRestartTimer = setTimeout(() => {
      this.iceRestartTimer = undefined;
      if (this.hasEnded() || !this.session || String(this.session.state) !== SIP_STATE.Established) {
        return;
      }
      void this.attemptIceRestart();
    }, delay);
  }

  /**
   * The unified media state path. Both of the browser's inputs feed it, and
   * it deduplicates them: `connectionState` and `iceConnectionState` both
   * reach the one handler.
   */
  private onMediaState(state: string): void {
    const mapped = trackedMediaState(state);
    if (mapped === undefined || mapped === this.lastMediaState) {
      return;
    }
    // Early media has a connection before the call is open. What becomes
    // of it is dealt with once there is a dialog to restart it in. So is the
    // media of a transfer's target, which is not answered yet.
    if (this.closedEmitted || this.locallyEnded || !this.openEmitted || this.referral) {
      return;
    }
    this.lastMediaState = mapped;

    if (mapped === 'failed') {
      this.onMediaFailed();
    } else if (mapped === 'disconnected') {
      // The warning of the lost connectivity is raised on the transition
      // itself, with no data, whichever way it began.
      this.iceWarningCleared = false;
      this.publishIceWarning(true);
      this.emit('warning', 'ice-connectivity-lost');
      this.onMediaDisconnected();
    } else {
      this.finishIceRestart();
    }
  }

  private onMediaDisconnected(): void {
    // `reconnecting` is emitted only when a restart actually begins, and a
    // disconnected connectivity is restarted only with evidence that the
    // media has actually stopped: a low-bytes warning in force. Without it
    // the call stays open and waits — the connectivity returns, or the
    // browser fails it, which does start a restart, or the statistics
    // bring the evidence, which does too.
    if (this.hasLowBytesEvidence()) {
      void this.restartIce();
    }
  }

  private onMediaFailed(): void {
    // A failure is treated as final in every browser but Chrome: the
    // others do not update their connection states after an ICE restart, so
    // it cannot tell whether one finished, and does not retry what it
    // cannot see. The fatal branch is code 31003 with the call ended.
    if (!canObserveIceRestart()) {
      this.fail(
        voiceMLError(ErrorCode.ConnectionTimeout, 'The connection with the platform was interrupted.'),
        true,
      );
      return;
    }
    if (this.reconnectingMedia) {
      // The end of an ICE cycle during a reconnection: it is retried with
      // backoff until the budget runs out.
      this.retryOrGiveUp();
      return;
    }
    this.beginMediaReconnect('ICE failed');
    void this.restartIce();
  }

  private onLowBytesWarning(): void {
    // The low-bytes failure counts only while the ICE connectivity is
    // disconnected, and only when no restart is on the way already.
    if (
      this.hasEnded() ||
      !this.openEmitted ||
      this.referral !== undefined ||
      this.lastMediaState !== 'disconnected' ||
      this.iceRestartPending
    ) {
      return;
    }
    void this.restartIce();
  }

  private hasLowBytesEvidence(): boolean {
    return LOW_BYTES_WARNINGS.some((name) => this.monitor.hasActiveWarning(name));
  }

  private onGatheringStateChange(pc: RTCPeerConnection): void {
    if (this.hasEnded()) {
      return;
    }
    if (pc.iceGatheringState === 'gathering') {
      clearTimeout(this.iceGatheringTimer);
      this.iceGatheringTimer = setTimeout(() => {
        this.iceGatheringTimer = undefined;
        this.onGatheringFailure();
      }, ICE_GATHERING_TIMEOUT_MS);
    } else if (pc.iceGatheringState === 'complete') {
      clearTimeout(this.iceGatheringTimer);
      this.iceGatheringTimer = undefined;
      if (!this.hasIceCandidates) {
        this.onGatheringFailure();
      }
    }
  }

  /**
   * Gathering that times out, or completes without a candidate, ends an
   * ICE cycle the way a failure does. Before the answer there is no dialog
   * to restart, so remember it for replayMediaState().
   */
  private onGatheringFailure(): void {
    if (this.hasEnded()) {
      return;
    }
    this.iceGatheringFailed = true;
    if (!this.openEmitted || this.referral) {
      return;
    }
    if (this.reconnectingMedia) {
      this.retryOrGiveUp();
      return;
    }
    this.beginMediaReconnect('ICE gathering failed');
    if (this.session && String(this.session.state) === SIP_STATE.Established && !this.iceRestartPending) {
      void this.attemptIceRestart();
    }
  }

  private async offerIceRestart(session: Session): Promise<void> {
    const status = await this.sendOffer(session, true);

    // It is said even when the answer comes after the deadline.
    if (status === 481 || status === 408) {
      this.failDialogGone(status);
      return;
    }

    if (!this.iceRestartPending) {
      return;
    }

    if (status === 491) {
      clearTimeout(this.iceRetryTimer);
      const deadline = this.iceRestartTimer;
      this.iceRetryTimer = setTimeout(() => {
        this.iceRetryTimer = undefined;
        // The socket can have gone meanwhile. The offer waits for the next
        // one as the first did, unless another attempt has taken its place.
        this.whenConnected(() => {
          if (this.iceRestartPending && this.iceRestartTimer === deadline && String(session.state) === SIP_STATE.Established) {
            void this.offerIceRestart(session);
          }
        });
      }, this.glareDelay());
      return;
    }

    // Media that never stopped raises no change of state to say that it is
    // back. An offer that was refused leaves it as it was.
    if (this.isIceConnected()) {
      this.finishIceRestart();
    } else if (status !== 200 && this.trackedPc?.iceConnectionState === 'failed') {
      this.failIceRestart(voiceMLError(ErrorCode.MediaConnectionFailed, `ICE restart rejected with SIP ${status}.`));
    }
    // Otherwise the change of state, or the deadline, settles it.
  }

  // Sends the offer, and answers with the status it was given. An offer that
  // could not be sent, because the far side's own is being answered, counts
  // as 491: that is what it would have met. So does one that would follow
  // another of ours too soon, or that went down with its socket: sip.js says
  // 408 of that one in the end, when nothing is known of the call.
  private async sendOffer(session: Session, iceRestart: boolean, fatalOnError = true): Promise<number> {
    if (this.offerPending) {
      return 491;
    }
    const losses = this.signallingLosses;
    this.offerPending = true;
    let answered: number;
    try {
      answered = await this.exchangeOffer(session, iceRestart);
    } catch (error) {
      // Recovery offers cannot restore the call after a local failure and
      // keep their existing fatal behaviour. An optional video upgrade is
      // different: its offer fails, its track is rolled back by the caller,
      // and the established audio dialog stays up.
      if (fatalOnError) {
        this.fail(asVoiceMLError(error, ErrorCode.MediaConnectionFailed));
      }
      return 500;
    } finally {
      this.offerPending = false;
    }
    // sip.js answers for a socket that goes while an offer is out: 503 when
    // it cannot be sent, and 408 in the end when nothing comes back.
    const unsent = (answered === 408 || answered === 503) && losses !== this.signallingLosses;
    const status = unsent ? 491 : answered;
    this.settleSignalling(losses === this.signallingLosses ? status : 491);
    return status;
  }

  /**
   * sip.js 0.21.2's Session.invite() does not forward a final 3xx to the
   * caller's delegate and leaves pendingReinvite set when one arrives. Wrap
   * the dialog method just for this offer so the redirect completes the same
   * rollback path as a rejection. The core dialog has already rolled its own
   * signalling state back before this callback runs.
   *
   * It also calls the delegate's onAccept for a 200 whose answer the browser
   * could not apply, once it has hung up over it: `unusable` hears of that one.
   */
  private invite(
    session: Session,
    options: SessionInviteOptions,
    unusable: (error: VoiceMLError) => void,
  ): ReturnType<Session['invite']> {
    const dialog = session.dialog;
    const requested = options.requestDelegate;
    if (!dialog) {
      return session.invite(options);
    }

    reviveSenders((session.sessionDescriptionHandler as MediaCapableSdh | undefined)?.peerConnection);

    const pending = session as unknown as { pendingReinvite: boolean };
    const invite = dialog.invite;
    const restore = (): void => {
      dialog.invite = invite;
      this.offerUnanswered = false;
    };
    this.offerUnanswered = true;

    dialog.invite = (delegate, requestOptions) => invite.call(dialog, {
      ...(delegate ?? {}),
      onRedirect: (response) => {
        delegate?.onRedirect?.(response);
        void Promise.resolve()
          .then(() => session.sessionDescriptionHandler?.rollbackDescription?.())
          .catch(() => undefined)
          .then(() => {
            pending.pendingReinvite = false;
            restore();
            requested?.onRedirect?.(response);
          });
      },
    }, requestOptions);

    try {
      return session.invite({
        ...options,
        requestDelegate: {
          ...requested,
          onAccept: (response) => {
            restore();
            if (String(session.state) === SIP_STATE.Terminated) {
              unusable(unusableAnswer());
              return;
            }
            requested?.onAccept?.(response);
          },
          onReject: (response) => {
            restore();
            requested?.onReject?.(response);
          },
        },
      }).catch((error: unknown) => {
        restore();
        throw error;
      });
    } catch (error) {
      restore();
      throw error;
    }
  }

  private async exchangeOffer(session: Session, iceRestart: boolean): Promise<number> {
    const usual = this.sdhOptions as SessionDescriptionHandlerOptions & { offerOptions?: RTCOfferOptions };
    // A call on hold keeps its direction through every offer that follows:
    // a recovery re-INVITE or an ICE restart must not let the held audio
    // come back on its own.
    const sessionModifiers = session.sessionDescriptionHandlerModifiersReInvite;
    if (this.held) {
      session.sessionDescriptionHandlerModifiersReInvite = [...sessionModifiers, directionModifier('sendonly')];
    }
    let status: number;
    this.makingOffer = true;
    try {
      status = await new Promise<number>((resolve, reject) => {
        this.invite(session, {
          sessionDescriptionHandlerOptions: (iceRestart
            ? { ...usual, offerOptions: { ...usual.offerOptions, iceRestart: true } }
            : usual) as SessionDescriptionHandlerOptions,
          requestDelegate: {
            onAccept: () => resolve(200),
            onReject: (response) => resolve(response.message.statusCode ?? 500),
            onRedirect: (response) => {
              const status = response.message.statusCode ?? 302;
              const redirected = mapSipResponseError(
                status,
                response.message.reasonPhrase,
                readHeader(response.message, 'X-Twilio-Error'),
              );
              reject(voiceMLError(ErrorCode.MediaConnectionFailed, redirected.message, redirected));
            },
          },
        }, reject)
          .then(() => {
            this.makingOffer = false;
          })
          .catch(reject);
      });
    } catch (error) {
      if (!isOfferTransactionConflict(error)) {
        throw error;
      }
      status = 491;
    } finally {
      this.makingOffer = false;
      // The hold direction is this offer's alone: restore the standing
      // modifiers, and the options sip.js keeps for those that follow.
      session.sessionDescriptionHandlerModifiersReInvite = sessionModifiers;
      session.sessionDescriptionHandlerOptionsReInvite = this.answerOptions();
    }

    // sip.js asks its media handler to take back an offer that came to
    // nothing, which its browser handler does not know how to do. Left in
    // place, it would stand in the way of the next one.
    const connection = (session.sessionDescriptionHandler as MediaCapableSdh | undefined)?.peerConnection;
    if (status !== 200 && connection?.signalingState === 'have-local-offer') {
      await connection.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
    }

    return status;
  }

  private isIceConnected(): boolean {
    const state = this.trackedPc?.iceConnectionState;
    return state === 'connected' || state === 'completed';
  }

  private clearIceRestart(): void {
    clearTimeout(this.iceRestartTimer);
    clearTimeout(this.iceRetryTimer);
    this.iceRestartTimer = undefined;
    this.iceRetryTimer = undefined;
    this.iceRestartPending = false;
  }

  private finishIceRestart(): void {
    this.clearIceRestart();
    clearTimeout(this.iceGatheringTimer);
    this.iceGatheringTimer = undefined;
    this.iceGatheringFailed = false;
    this.lastMediaState = 'connected';
    if (this.closedEmitted || this.locallyEnded) {
      return;
    }
    if (!this.iceWarningCleared) {
      this.iceWarningCleared = true;
      // The warning is cleared on the recovery — on the recovery of a
      // disconnection that never became a reconnection, and after a
      // failure that never raised it.
      this.publishIceWarning(false);
      this.emit('warningCleared', 'ice-connectivity-lost');
    }
    this.reconnectingMedia = false;
    this.maybeFinishRecovery();
  }

  /**
   * `reconnected` belongs to one recovery of signalling or media, and waits
   * for both. A plain ICE disconnection may never have started an ICE restart,
   * so its last state, not reconnectingMedia alone, holds the recovery open.
   */
  private maybeFinishRecovery(): void {
    if (
      !this.recoveryPending ||
      this.hasEnded() ||
      this.signalling !== 'up' ||
      this.reconnectingMedia ||
      this.lastMediaState === 'disconnected' ||
      this.lastMediaState === 'failed'
    ) {
      return;
    }
    this.recoveryPending = false;
    this.emit('reconnected');
    void this.flushPending();
  }

  private failIceRestart(error: VoiceMLError, localMediaFailure?: boolean): void {
    this.clearIceRestart();
    this.fail(error, localMediaFailure);
  }

  // Ends the call at both ends, for a reason found here. A fatal failure of
  // the media on this side travels marked as one, so the Call ends it the
  // way a media disconnect error ends: disconnect, then error.
  private fail(error: VoiceMLError, localMediaFailure?: boolean): void {
    if (this.hasEnded()) {
      return;
    }
    this.pendingEnd = localMediaFailure
      ? { cause: 'hangup', error, localMediaFailure: true }
      : { cause: 'hangup', error };
    this.disconnect();
    this.emitClosed(this.pendingEnd);
  }

  /**
   * Ends the call whose initial microphone acquisition failed: the call
   * closes with `disconnect`, then the error. The transport resolves
   * connect() with the call and invokes this in its own turn, once the
   * Device has exposed the call.
   */
  failInitialInput(error: VoiceMLError): void {
    this.fail(error);
  }

  reject(options?: RejectOptions): void {
    // What was queued while the call rang is never sent: the refusal ends
    // the call without emitClosed, so its waiters settle here instead.
    this.settlePending();
    this.rejectStatus = options?.statusCode ?? 600;
    this.locallyEnded = true;
    this.cleanupMediaHandlers();
    if (!this.session || this.outgoing) {
      return;
    }
    if (String(this.session.state) === SIP_STATE.Initial) {
      this.endSession(this.session);
    }
  }

  ignore(): void {
    // What was queued while the call rang is never sent: the call ends here
    // without a final response and without emitClosed, so its waiters settle
    // here instead.
    this.settlePending();
    this.locallyEnded = true;
    this.ignored = true;
    this.cleanupMediaHandlers();
    // Deliberately sends no SIP final response: the caller continues ringing
    // other registrations of the identity until another answers or times out.
    // Nothing is left to do for it here, so the transport forgets it.
    this.onTerminated?.();
  }

  disconnect(): void {
    // What was queued while the call rang is never sent: a call ended here
    // skips emitClosed, so its waiters settle here instead.
    this.settlePending();
    this.locallyEnded = true;
    const superseded = this.referral?.previousSession;
    this.referral = undefined;
    if (superseded && superseded !== this.session) {
      this.endSupersededSession(superseded);
    }
    // A call ended here has nothing left to wait for and nothing to recover:
    // its answer deadlines and its glare recovery must not fire later. A
    // termination queued while signalling is down untracks the call without
    // emitClosed, so no later release() comes to clear them.
    this.cancelAnswerDeadlines();
    clearTimeout(this.signallingTimer);
    this.cleanupMediaHandlers();
    if (!this.session) {
      this.pendingDisconnect = true;
      this.onTerminated?.();
      return;
    }

    this.endSession(this.session);
    // The target of a transfer has this device's microphone before it answers,
    // and may never answer the CANCEL.
    if (superseded) {
      this.session.sessionDescriptionHandler?.close();
    }
  }

  /**
   * Ends the call whatever its state, and lets go of all it holds: the
   * transport is going away.
   */
  release(): void {
    // What was queued while the call rang is never sent, whichever way the
    // call lets go of its resources.
    this.settlePending();
    this.onTerminated = undefined;
    this.onUnanswered = undefined;
    this.discardEvents();
    if (!this.hasEnded()) {
      this.disconnect();
    }
    // Also for a call that has ended: the unsent-termination path skips
    // emitClosed, and its deadlines and glare recovery outlive it.
    this.cancelAnswerDeadlines();
    clearTimeout(this.signallingTimer);
    this.cleanupMediaHandlers();
    this.session?.sessionDescriptionHandler?.close();
    this.removeAllListeners();
  }

  // Tells the far side that the call is over. With signalling down the
  // request waits for it: sip.js would count one that cannot be sent as
  // sent, and the far side would hold the call until its media timed out.
  // Here the call ends at once either way, its microphone included.
  private endSession(session: Session): void {
    // A dialog termination (BYE/CANCEL/refusal) must survive an identity change:
    // it ends a dialog of the identity that placed it, so it is queued with a
    // termination flag the transport keeps when the user agent is replaced.
    const sent = this.whenConnected(() => this.sendEndOf(session), true);
    if (!sent) {
      session.sessionDescriptionHandler?.close();
      this.onTerminated?.();
    }
  }

  private sendEndOf(session: Session): void {
    void this.sendEnd(session).catch((error: unknown) => {
      session.userAgent.getLogger('voiceml.call').warn(`The end of the call could not be sent: ${String(error)}`);
    });
  }

  // Asynchronous for what sip.js throws, not for what it does: the request
  // leaves before this returns.
  private async sendEnd(session: Session): Promise<void> {
    const state = String(session.state);
    if (state === SIP_STATE.Established) {
      await session.bye();
    } else if (state === SIP_STATE.Initial || state === SIP_STATE.Establishing) {
      await (isInviter(session)
        ? session.cancel()
        : (session as Invitation).reject(REJECT_RESPONSES[this.rejectStatus]));
    }
  }

  mute(shouldMute = true): void {
    this.muted = shouldMute;
    this.applyMuteToTracks();
  }

  isMuted(): boolean {
    return this.muted;
  }

  private tones = Promise.resolve();

  sendDigits(digits: string): Promise<void> {
    const result = this.tones.then(() => this.playDigits(digits));
    this.tones = result.catch(() => undefined);
    return result;
  }

  private async playDigits(digits: string): Promise<void> {
    if (this.session && String(this.session.state) === SIP_STATE.Established) {
      await this.sendEstablishedDigits(digits);
      return;
    }

    if (!this.session || this.hasEnded()) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot send DTMF: the signalling connection is gone.');
    }

    // The call is still ringing. Digits are taken with the answer, not at
    // once. They are kept for it.
    await new Promise<void>((resolve, reject) => {
      this.pending.push({
        reject,
        run: async () => {
          try {
            await this.sendEstablishedDigits(digits);
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      });
    });
  }

  private async sendEstablishedDigits(digits: string): Promise<void> {
    const session = this.session;
    if (!session) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot send DTMF: the signalling connection is gone.');
    }

    for (const run of digits.match(/w|[^w]+/g) ?? []) {
      if (String(session.state) !== SIP_STATE.Established) return;
      if (run === 'w') {
        await pause(this.mediaConfig.dtmfPauseMs);
        continue;
      }

      const sdh = session.sessionDescriptionHandler;
      // insertDTMF replaces queued tones. Drain the run (100 ms tone,
      // 70 ms gap per WebRTC defaults) before a pause or another insertion.
      if (sdh?.sendDtmf(run)) {
        await pause(run.length * 170);
        continue;
      }

      // RFC 2976 SIP INFO fallback when the peer connection has no DTMF sender.
      for (const ch of run) await this.sendDtmfInfo(session, ch);
    }
  }

  async sendMessage(message: CallMessage): Promise<void> {
    if (this.session && String(this.session.state) === SIP_STATE.Established) {
      await this.sendEstablishedMessage(message);
      return;
    }

    if (!this.session || this.hasEnded()) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot send a message: the signalling connection is gone.');
    }

    // The call is still ringing. The message is taken with the answer, not
    // at once. It is kept for it, and
    // the promise settles when the platform has taken the sent message.
    await new Promise<void>((resolve, reject) => {
      this.pending.push({
        reject,
        run: async () => {
          try {
            await this.sendEstablishedMessage(message);
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      });
    });
  }

  private async sendEstablishedMessage(message: CallMessage): Promise<void> {    const session = this.session;
    if (!session) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot send a message: the signalling connection is gone.');
    }

    const payload = JSON.stringify({
      content: message.content,
      contentType: message.contentType,
      messageType: message.messageType,
      voiceEventSid: message.voiceEventSid,
    });

    await this.request((requestDelegate) =>
      session.message({
        requestOptions: {
          body: {
            contentDisposition: 'render',
            // The SIP body is the envelope, regardless of the enclosed content.
            contentType: 'application/json',
            content: payload,
          },
        },
        requestDelegate,
      }),
    );
  }

  async postFeedback(score: FeedbackScoreInput | null, issue: FeedbackIssue | null | undefined, direction: CallDirection): Promise<void> {
    await this.mediaConfig.postFeedback?.(score, issue, direction, this);
  }

  /** Whether the call is on hold: its media offer asks the far side not to expect audio. */
  isOnHold(): boolean {
    return this.held;
  }

  /**
   * Puts the call on hold, or takes it off: a re-INVITE whose media is
   * `sendonly` while held — the audio this device sends stops, and the far
   * side may hear what the platform plays for a held call — and `sendrecv`
   * when taken off. Resolves once the platform accepted the change, and
   * rejects when it refused it or the call cannot be held. A hold that is
   * already in force, or already off, resolves without touching the wire.
   */
  hold(onHold = true): Promise<void> {
    const run = this.mediaChangeChain.then(() => this.doHold(onHold));
    this.mediaChangeChain = run.catch(() => undefined);
    return run as Promise<void>;
  }

  /** Silences this call's media without signalling, for a handoff. */
  isolateAudio(isolated: boolean): void {
    if (this.isolated === isolated) {
      return;
    }
    this.isolated = isolated;
    this.applyMuteToTracks();
    this.applyCameraState();
    this.applyPlaybackState();
  }

  /** Whether the call's audio is silenced: muted, held or isolated by a handoff. */
  private silenced(): boolean {
    return this.muted || this.held || this.isolated;
  }

  /** Whether remote playback is suspended: held, or isolated by a handoff. Mute affects the microphone only. */
  private audioIsolated(): boolean {
    return this.held || this.isolated;
  }

  /**
   * Blanks the camera of a call that is held or isolated by a handoff: its
   * direction is still `sendonly`, as the audio's is. What the application had
   * switched off itself stays off on resume. Mute is the microphone's alone.
   */
  private applyCameraState(): void {
    const { videoTrack } = this;
    if (this.audioIsolated()) {
      if (videoTrack?.enabled) {
        videoTrack.enabled = false;
        this.blankedVideo = videoTrack;
      }
      return;
    }
    if (videoTrack && this.blankedVideo === videoTrack) {
      videoTrack.enabled = true;
    }
    this.blankedVideo = undefined;
  }

  /** Serializes hold and camera re-INVITEs: one at a time, in the order asked. */
  private mediaChangeChain: Promise<unknown> = Promise.resolve();

  private async doHold(onHold: boolean): Promise<void> {
    if (this.held === onHold) {
      return;
    }
    if (this.hasEnded()) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot hold: the call has ended.');
    }
    const { session } = this;
    if (!session || String(session.state) !== SIP_STATE.Established) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot hold: the call is not established.');
    }
    for (let attempt = 1; ; attempt += 1) {
      await this.waitForMediaOffer();
      if (this.hasEnded()) {
        throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot hold: the call has ended.');
      }
      if (await this.exchangeHoldOffer(session, onHold)) {
        break;
      }
      if (attempt === 3) {
        throw new InvalidStateError('The hold offer kept meeting another re-INVITE; try again.');
      }
      await pause(this.glareDelay());
    }
    this.held = onHold;
    session.sessionDescriptionHandlerOptionsReInvite = this.answerOptions();
    this.applyMuteToTracks();
    this.applyCameraState();
    this.applyPlaybackState();
  }

  /**
   * What the far side's own offers are answered with: a call that is held
   * stays so whatever they offer. This device's offers state their direction
   * themselves, and take their options without it.
   */
  private answerOptions(): SessionDescriptionHandlerOptions {
    return this.held ? ({ ...this.sdhOptions, hold: true } as SessionDescriptionHandlerOptions) : this.sdhOptions;
  }

  /**
   * The offer that holds or unholds: the dialog's media direction alone
   * changes. False when it met an offer of the far side's (491).
   */
  private async exchangeHoldOffer(session: Session, onHold: boolean): Promise<boolean> {
    const sessionModifiers = session.sessionDescriptionHandlerModifiersReInvite;
    session.sessionDescriptionHandlerModifiersReInvite = [
      ...sessionModifiers,
      directionModifier(onHold ? 'sendonly' : 'sendrecv'),
    ];
    this.makingOffer = true;
    let glare = false;
    try {
      await this.request((delegate, fail) =>
        this.invite(session, {
          sessionDescriptionHandlerOptions: this.sdhOptions,
          requestDelegate: {
            ...delegate,
            onReject: (response) => {
              glare = response.message.statusCode === 491;
              delegate.onReject?.(response);
            },
          },
        }, fail).catch((error: unknown) => {
          glare = isOfferTransactionConflict(error);
          throw error;
        }),
      );
      return true;
    } catch (error) {
      if (glare) {
        return false;
      }
      throw error;
    } finally {
      this.makingOffer = false;
      // The hold direction is this offer's alone; the standing modifiers
      // and options return as they were.
      session.sessionDescriptionHandlerModifiersReInvite = sessionModifiers;
      session.sessionDescriptionHandlerOptionsReInvite = this.answerOptions();
      // An offer that came to nothing leaves the handler with a standing
      // local offer, which would stand in the way of the next one.
      const connection = (session.sessionDescriptionHandler as MediaCapableSdh | undefined)?.peerConnection;
      if (connection?.signalingState === 'have-local-offer') {
        await connection.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
      }
    }
  }

  /** The direction on the wire, for the events this call publishes. */
  private direction(): CallDirection {
    return this.outgoing ? 'OUTGOING' : 'INCOMING';
  }

  /** Publishes the queued samples as one metrics-sample event. */
  private publishMetrics(): Promise<void> {
    const batch = this.metricSamples.splice(0);
    if (batch.length === 0) {
      return Promise.resolve();
    }
    return this.mediaConfig.postMetrics?.(batch, this.direction(), this) ?? Promise.resolve();
  }

  /** Publishes a quality warning. */
  private publishWarning(data: WarningData, wasCleared: boolean): void {
    const { group, name } = insightsWarning(data);
    // Constant input is ignored while the call is muted (expected).
    if (name === 'constant-audio-input-level' && this.muted) {
      return;
    }
    const level = name === 'constant-audio-output-level' || wasCleared ? 'INFO' : 'WARN';
    const payloadData: Record<string, unknown> = { threshold: data.threshold.value };
    const value = data.values.length > 0 ? data.values : data.value;
    if (value) {
      if (Array.isArray(value)) {
        payloadData.values = value.map((each) => Math.round(each * 100) / 100);
      } else {
        payloadData.value = value;
      }
    }
    void this.mediaConfig.postQualityEvent?.(
      level,
      `${group}-warning-${wasCleared ? 'cleared' : 'raised'}`,
      name,
      { data: payloadData },
      this.direction(),
      this,
    );
  }

  /** Publishes the lost or restored ICE connectivity. */
  private publishIceWarning(raised: boolean): void {
    void this.mediaConfig.postQualityEvent?.(
      raised ? 'WARN' : 'INFO',
      raised ? 'network-quality-warning-raised' : 'network-quality-warning-cleared',
      'ice-connectivity-lost',
      {
        message: raised
          ? 'ICE liveliness check failed. May be having trouble connecting to the platform'
          : 'ICE liveliness check succeeded. Connection with the platform restored',
      },
      this.direction(),
      this,
    );
  }

  // Sends a request in the dialog, and settles with its answer. sip.js would
  // wait 32 seconds for one that does not come.
  private request(
    send: (delegate: Core.OutgoingRequestDelegate, fail: (error: unknown) => void) => Promise<unknown>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = this.expectAnswer(reject);
      const fail = (error: unknown): void => {
        this.forgetAnswer(deadline);
        reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
      };
      const refused: NonNullable<Core.OutgoingRequestDelegate['onReject']> = (response) => {
        this.forgetAnswer(deadline);
        reject(
          mapSipResponseError(
            response.message.statusCode ?? 500,
            response.message.reasonPhrase,
            readHeader(response.message, 'X-Twilio-Error'),
          ),
        );
      };
      send({
        onAccept: () => {
          this.forgetAnswer(deadline);
          resolve();
        },
        onReject: refused,
        onRedirect: refused,
      }, fail).catch(fail);
    });
  }

  private expectAnswer(fail: (error: VoiceMLError) => void): ReturnType<typeof setTimeout> {
    const deadline = setTimeout(() => {
      this.answerDeadlines.delete(deadline);
      this.onUnanswered?.();
      fail(
        voiceMLError(ErrorCode.SignalingConnectionError, `The platform did not answer within ${ANSWER_TIMEOUT_MS / 1000} seconds.`),
      );
    }, ANSWER_TIMEOUT_MS);
    this.answerDeadlines.add(deadline);
    return deadline;
  }

  // A deadline that settled is forgotten. A cancelled one leaves the promise
  // inside request() pending, which nothing surfaces: the public layer keeps
  // a send's promise inside the SDK, and a closed call has no completion to
  // report.
  private forgetAnswer(deadline: ReturnType<typeof setTimeout> | undefined): void {
    if (deadline === undefined) {
      return;
    }
    clearTimeout(deadline);
    this.answerDeadlines.delete(deadline);
  }

  // An ended call's deadlines must not fire: onUnanswered asks the transport
  // for a liveness check, which sends the platform a question for a call
  // that is gone.
  private cancelAnswerDeadlines(): void {
    for (const deadline of this.answerDeadlines) {
      clearTimeout(deadline);
    }
    this.answerDeadlines.clear();
  }

  getLocalStream(): MediaStream | undefined {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    return sdh?.localMediaStream;
  }

  getRemoteStream(): MediaStream | undefined {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    return sdh?.remoteMediaStream;
  }

  getPeerConnection(): RTCPeerConnection | undefined {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    return sdh?.peerConnection;
  }

  async setLocalStream(stream: MediaStream): Promise<void> {
    await (await this.openHeldInput(stream)).use();
  }

  /** Adds an SDK-owned camera track and negotiates it with a re-INVITE. */
  startVideo(track: MediaStreamTrack): Promise<void> {
    const run = this.mediaChangeChain.then(() => this.addVideo(track));
    this.mediaChangeChain = run.catch(() => undefined);
    return run;
  }

  /** Removes an SDK-owned camera track and negotiates its removal. */
  stopVideo(track: MediaStreamTrack): Promise<void> {
    const run = this.mediaChangeChain.then(() => this.removeVideo(track));
    this.mediaChangeChain = run.catch(() => undefined);
    return run;
  }

  private async addVideo(track: MediaStreamTrack): Promise<void> {
    await this.waitForMediaOffer();
    const { session, sdh } = this.videoMedia();
    if (this.videoTrack === track) {
      return;
    }
    if (this.videoTrack) {
      throw new InvalidStateError('Camera video is already active on this call.');
    }

    try {
      // Before it is attached: a held call sends no first frame either.
      this.videoTrack = track;
      this.applyCameraState();
      if (!(await this.reuseVideoTransceiver(sdh, track))) {
        // sip.js updates only the kinds present here. Passing no audio track is
        // deliberate: the established microphone and its processing stay put.
        await sdh.setLocalMediaStream(this.runtime.createStream([track]));
      }
      await this.offerVideoChange(session);
    } catch (error) {
      if (this.videoTrack === track) {
        this.videoTrack = undefined;
      }
      // setLocalMediaStream may have attached the track before failing, and a
      // refused offer leaves its sender behind. Both paths roll back locally.
      try {
        this.detachVideoTrack(sdh, track);
      } catch {
        // The caller stops the track even if a broken media handler cannot
        // detach it; do not turn that cleanup into a call-ending failure.
      }
      throw error;
    }
  }

  /**
   * Sends the track in the media section an earlier camera left. `addTrack`,
   * which sip.js calls, never takes a transceiver that has sent before: each
   * start of the camera would add a section to every later offer.
   */
  private async reuseVideoTransceiver(sdh: VideoCapableSdh, track: MediaStreamTrack): Promise<boolean> {
    const idle = sdh.peerConnection
      .getTransceivers?.()
      .find(({ sender, receiver, direction }) => receiver.track.kind === 'video' && !sender.track && direction !== 'stopped');
    if (!idle) {
      return false;
    }
    await idle.sender.replaceTrack(track);
    idle.sender.setStreams?.(sdh.localMediaStream);
    idle.direction = 'sendrecv';
    sdh.localMediaStream.addTrack(track);
    this.announceTrack(sdh.localMediaStream, 'addtrack', track);
    return true;
  }

  /** Explicit changes of a MediaStream raise no event by themselves: sip.js's do. */
  private announceTrack(stream: MediaStream, event: 'addtrack' | 'removetrack', track: MediaStreamTrack): void {
    if (typeof MediaStreamTrackEvent === 'function') {
      stream.dispatchEvent(new MediaStreamTrackEvent(event, { track }));
    }
  }

  private async removeVideo(track: MediaStreamTrack): Promise<void> {
    if (this.videoTrack !== track) {
      return;
    }
    await this.waitForMediaOffer();
    const { session, sdh } = this.videoMedia();
    // Removal is not rolled back if the offer fails: the ended track sends no
    // video, and a later recovery offer can reconcile the media section.
    this.videoTrack = undefined;
    this.detachVideoTrack(sdh, track);
    await this.offerVideoChange(session);
  }

  private videoMedia(): { session: Session; sdh: VideoCapableSdh } {
    if (this.hasEnded()) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot change camera video: the call has ended.');
    }
    const { session } = this;
    if (!session || String(session.state) !== SIP_STATE.Established) {
      throw voiceMLError(ErrorCode.SignalingConnectionError, 'Cannot change camera video: the call is not established.');
    }
    const sdh = session.sessionDescriptionHandler as MediaCapableSdh | undefined;
    if (
      !sdh?.localMediaStream ||
      !sdh.peerConnection ||
      typeof sdh.setLocalMediaStream !== 'function'
    ) {
      throw voiceMLError(ErrorCode.MediaConnectionFailed, 'This media handler cannot change camera video.');
    }
    return { session, sdh: sdh as VideoCapableSdh };
  }

  /**
   * Waits for an offer already being made or answered: this device's own ICE
   * restart or recovery offer, or one of the far side's. The platform makes
   * one to both ends of a call as it connects them, and it is over only with
   * its ACK.
   */
  private async waitForMediaOffer(): Promise<void> {
    const deadline = Date.now() + OFFER_TURN_TIMEOUT_MS;
    while (this.offerUnderWay()) {
      if (Date.now() >= deadline) {
        throw new InvalidStateError('A re-INVITE is already in flight; try again.');
      }
      await pause(100);
      if (this.hasEnded()) {
        return;
      }
    }
  }

  /** Whether an offer of either side holds the dialog's one INVITE transaction (RFC 3261, 14.1). */
  private offerUnderWay(): boolean {
    const dialog = this.session?.dialog as
      | { reinviteUserAgentClient?: unknown; reinviteUserAgentServer?: unknown }
      | undefined;
    return (
      this.offerPending ||
      this.makingOffer ||
      dialog?.reinviteUserAgentClient !== undefined ||
      dialog?.reinviteUserAgentServer !== undefined
    );
  }

  /** A video offer reports failure to its caller without ending audio. */
  private async offerVideoChange(session: Session): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const status = await this.sendOffer(session, false, false);
      if (status === 200) {
        return;
      }
      if (status !== 491) {
        throw voiceMLError(
          ErrorCode.MediaConnectionFailed,
          `The platform refused the camera video change (SIP ${status}).`,
        );
      }
      await pause(this.glareDelay());
    }
    throw new InvalidStateError('The camera video offer kept meeting another re-INVITE; try again.');
  }

  private detachVideoTrack(sdh: MediaCapableSdh, track: MediaStreamTrack): void {
    const connection = sdh.peerConnection;
    for (const sender of connection?.getSenders() ?? []) {
      if (sender.track === track) {
        connection?.removeTrack(sender);
      }
    }

    const local = sdh.localMediaStream;
    if (!local?.getVideoTracks().includes(track)) {
      return;
    }
    local.removeTrack(track);
    this.announceTrack(local, 'removetrack', track);
  }

  // sip.js answers 491 to an offer that arrives once its own is sent, but
  // not while its own is still being made, which takes as long as finding
  // the addresses does. It would then take the far side's offer for the
  // answer to its own, and end the call over it.
  private refuseOffersWhileMakingOne(session: Session): void {
    const guarded = session as unknown as {
      onInviteRequest(request: { reject(options: { statusCode: number }): unknown }): void;
    };
    requireMembers('Session', session, ['onInviteRequest']);
    const answer = guarded.onInviteRequest.bind(session);
    guarded.onInviteRequest = (request) => {
      if (this.makingOffer) {
        request.reject({ statusCode: 491 });
      } else {
        answer(request);
      }
    };
  }

  private attachSession(session: Session): void {
    this.session = session;
    this.refuseOffersWhileMakingOne(session);
    session.sessionDescriptionHandlerModifiersReInvite = [this.mediaConfig.codecModifier, this.recordAnswerCodec];
    session.sessionDescriptionHandlerOptionsReInvite = this.answerOptions();

    session.delegate = {
      onCancel: (cancel) => {
        if (this.session !== session || this.locallyEnded || this.ignored) {
          return;
        }
        this.pendingEnd = { cause: 'cancel', answeredElsewhere: completedElsewhere(cancel) };
        this.emitClosed(this.pendingEnd);
      },
      onBye: (bye) => {
        void bye.accept();
        if (this.session !== session || this.locallyEnded || this.ignored) {
          return;
        }
        this.pendingEnd = { cause: 'hangup' };
        this.emitClosed(this.pendingEnd);
      },
      onMessage: (message: Message) => {
        if (this.session === session) {
          this.onIncomingMessage(message);
        } else {
          void message.accept().catch(() => undefined);
        }
      },
      onRefer: (referral) => this.followReferral(referral, session),
      onSessionDescriptionHandler: () => {
        if (this.session === session) {
          this.wireMediaHandlers();
          this.applyMuteToTracks();
        }
      },
    };

    session.stateChange.addListener((state) => {
      if (this.session !== session) {
        // A superseded dialog still has to release its own media, but its end
        // is not the end of the replacement the public Call now owns.
        if (String(state) === SIP_STATE.Terminated) {
          session.sessionDescriptionHandler?.close();
        }
        return;
      }
      this.onCurrentSessionState(session, String(state));
    });
  }

  private onCurrentSessionState(session: Session, state: string): void {
    if (this.referral && state === SIP_STATE.Terminated) {
      // The referral's response handler decides whether the previous dialog
      // can be restored. Untracking here would make that rollback impossible.
      return;
    }
    if (state === SIP_STATE.Established) {
      this.wireMediaHandlers();
      this.applyMuteToTracks();
      if (this.mediaConfig.dscp?.() ?? true) {
        markDscpPriority(session.sessionDescriptionHandler as MediaCapableSdh | undefined);
      }
      // Outgoing Inviter emits 'open' from requestDelegate.onAccept so
      // 200 OK headers (CallSid, AccountSid) and negotiated codec are
      // populated before Call raises 'accept'. A referral completes through
      // that delegate too, even when the original Call was incoming.
      if (!this.outgoing && !this.referral) {
        this.emitOpen();
      }
      return;
    }
    if (state === SIP_STATE.Terminated) {
      this.onCurrentSessionTerminated();
    }
  }

  private onCurrentSessionTerminated(): void {
    this.onTerminated?.();
    this.cleanupMediaHandlers();
    if (this.locallyEnded || this.ignored) {
      return;
    }
    // sip.js transitions to Terminated before it hands the final response to
    // the delegate, so wait one microtask for the cause and error.
    queueMicrotask(() => {
      if (this.setupPending || this.locallyEnded || this.ignored) {
        return;
      }
      if (this.iceRestartPending) {
        this.failIceRestart(voiceMLError(ErrorCode.MediaConnectionFailed, 'ICE restart ended the session.'));
      } else {
        // An end that nobody gave a reason for, with an offer of ours out, is
        // sip.js hanging up over an answer the browser would not take.
        this.emitClosed(this.pendingEnd ?? { cause: 'hangup', ...(this.offerUnanswered ? { error: unusableAnswer() } : {}) });
      }
    });
  }

  /**
   * sip.js handles some answer failures inside Inviter.onAccept and then
   * reports the acceptance to its request delegate. Observe the media handler
   * before that happens so the reason survives the resulting termination.
   */
  private observeMediaSetupErrors(sdh: SessionDescriptionHandler): void {
    if (this.observedMediaHandlers.has(sdh)) {
      return;
    }
    this.observedMediaHandlers.add(sdh);
    const setDescription = sdh.setDescription.bind(sdh);
    sdh.setDescription = async (...args) => {
      try {
        return await setDescription(...args);
      } catch (error) {
        this.captureMediaSetupError(error);
        throw error;
      }
    };
  }

  private captureMediaSetupError(error: unknown): void {
    if (this.openEmitted || this.hasEnded()) {
      return;
    }
    const failure = asVoiceMLError(error, ErrorCode.MediaConnectionFailed);
    this.pendingEnd ??= { cause: 'hangup', error: failure };
  }

  private wireMediaHandlers(): void {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    if (!sdh) {
      return;
    }

    this.observeMediaSetupErrors(sdh);
    this.initialInput.guard(sdh);
    const pc = sdh.peerConnection;
    if (pc && pc !== this.trackedPc && typeof pc.addEventListener === 'function') {
      this.cleanupIceListener();
      this.trackedPc = pc;
      this.hasIceCandidates = false;
      this.lastMediaState = undefined;
      this.onRemoteTrack = () => this.wireMediaHandlers();
      pc.addEventListener('track', this.onRemoteTrack);
      // Both of the browser's inputs — connectionState and
      // iceConnectionState — go through one deduplicated path, each with
      // the state its event is about. Chromium changes one after the
      // other, so the other one can still be the old state, and not a new
      // change.
      this.onIceStateChange = () => this.onMediaState(String(pc.iceConnectionState));
      this.onPeerStateChange = () => this.onMediaState(String(pc.connectionState));
      pc.addEventListener('iceconnectionstatechange', this.onIceStateChange);
      pc.addEventListener('connectionstatechange', this.onPeerStateChange);
      // The gathering timeout and the no-candidates check, which end an
      // ICE cycle the way a failure does.
      this.onGatheringChange = () => this.onGatheringStateChange(pc);
      pc.addEventListener('icegatheringstatechange', this.onGatheringChange);
      this.onCandidate = (event) => {
        // A null candidate is the end-of-candidates notification, not evidence
        // that gathering found an address. A light test rig may omit its event.
        if (event?.candidate !== null) {
          this.hasIceCandidates = true;
        }
      };
      pc.addEventListener('icecandidate', this.onCandidate);
    }

    const remote = sdh.remoteMediaStream;
    this.wireAudio(remote);
    // The volumes are measured from when the remote media arrives, which
    // for an outgoing call is while it still rings.
    if (!this.hasEnded() && remote && remote.getAudioTracks().length > 0) {
      this.monitor.startVolumes(sdh.localMediaStream, remote);
    }
  }

  private wireAudio(remote: MediaStream | undefined): void {
    const stream = this.wireableStream(remote);
    if (!stream) {
      return;
    }

    const el = document.createElement('audio');
    const deviceIds = this.mediaConfig.outputDeviceIds();
    const deviceId = deviceIds[0] ?? '';
    el.autoplay = !deviceId;
    el.srcObject = stream;
    this.audioElement = el;
    this.remoteStream = stream;
    this.remotePlayback = stream;
    this.outputIds = [...deviceIds];
    // The element is reported before it is asked to play.
    this.emit('audio', el);
    // The remote processor, when one is set, takes over what is played: the
    // element the application got stays the one in use, with its stream
    // swapped.
    void this.routeRemote();
    if (this.audioElement === el && !this.hasEnded()) {
      this.startMainPlayback();
      for (const extra of deviceIds.slice(1)) {
        this.wireExtra(extra);
      }
    }
  }

  /** Starts the main element's playback unless the call is silenced or already playing. */
  private startMainPlayback(): void {
    const el = this.audioElement;
    if (!el || this.stopPlayback || this.hasEnded() || this.audioIsolated()) {
      return;
    }
    this.stopPlayback = startPlayback(el, this.outputIds[0] ?? '', (error) => this.emit('error', error));
  }

  /** Pauses or resumes every output with the call's isolation state. */
  private applyPlaybackState(): void {
    if (this.audioIsolated()) {
      this.pausePlayback();
      return;
    }
    this.startMainPlayback();
    if (this.hasEnded()) {
      return;
    }
    for (const [deviceId, entry] of this.extraOutputs) {
      this.startExtraPlayback(deviceId, entry);
    }
  }

  private pausePlayback(): void {
    this.stopPlayback?.();
    this.stopPlayback = undefined;
    this.pauseElement(this.audioElement);
    for (const entry of this.extraOutputs.values()) {
      if (entry.playing) {
        entry.stop();
        entry.playing = false;
      }
      this.pauseElement(entry.element);
    }
  }

  private pauseElement(element: HTMLAudioElement | undefined): void {
    if (element && typeof element.pause === 'function') {
      element.pause();
    }
  }

  private startExtraPlayback(deviceId: string, entry: ExtraOutput): void {
    if (
      entry.playing ||
      this.extraOutputs.get(deviceId) !== entry ||
      this.hasEnded() ||
      this.audioIsolated()
    ) {
      return;
    }
    entry.stop = startPlayback(entry.element, '', (error) => this.emit('error', error));
    entry.playing = true;
  }

  /**
   * Plays the remote stream through the remote processor, when one is set,
   * on every output of the call, all of them fed the same audio.
   */
  private async routeRemote(): Promise<void> {
    const remote = this.remoteStream;
    // An ended call is past its cleanup: nothing may be processed for it,
    // or a processed stream would be recorded that no later release reaches.
    if (!remote || this.hasEnded()) {
      return;
    }
    const route = this.remoteRoute;
    let playback: MediaStream;
    try {
      playback = (await this.mediaConfig.processRemote?.(remote)) ?? remote;
    } catch {
      // A failing processor plays the raw stream. Only one remote processor
      // is set at a time, so what played before it is raw or a removed
      // processor's stream that is already destroyed, as a removal goes
      // back to raw before a new processor is added.
      playback = remote;
    }
    // A newer route was asked meanwhile — the processor was removed or
    // replaced, or the call ended. That route owns what is played; this
    // stale result must not take over, or the removed processor's stream
    // would play on with nobody to release it.
    if (route !== this.remoteRoute || this.hasEnded()) {
      return;
    }
    this.commitPlayback(playback);
  }

  /** Plays a stream on the call's element and every extra output. */
  private commitPlayback(playback: MediaStream): void {
    this.remotePlayback = playback;
    const elements = [this.audioElement, ...[...this.extraOutputs.values()].map((extra) => extra.element)];
    for (const element of elements) {
      // Setting the same stream again would restart the element's load.
      if (element && element.srcObject !== playback) {
        element.srcObject = playback;
      }
    }
  }

  /** The remote processor was added or removed: what is played follows it. */
  async rerouteRemoteAudio(): Promise<void> {
    this.remoteRoute += 1;
    const remote = this.remoteStream;
    if (!remote || this.hasEnded()) {
      return;
    }
    // Whatever processed stream played is gone with the processor that made
    // it, or there was none: the raw stream plays until the new route lands,
    // never a stopped one.
    this.commitPlayback(remote);
    await this.routeRemote();
  }

  /** The stream to play, where the call may play one on an element now. */
  private wireableStream(remote: MediaStream | undefined): MediaStream | null {
    const mayPlay = !this.outgoing || this.playbackAllowed;
    if (!mayPlay || !remote || remote.getAudioTracks().length === 0 || this.audioElement ||
        typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    return remote;
  }

  private cleanupIceListener(): void {
    const pc = this.trackedPc;
    if (pc && typeof pc.removeEventListener === 'function') {
      if (this.onIceStateChange) {
        pc.removeEventListener('iceconnectionstatechange', this.onIceStateChange);
      }
      if (this.onPeerStateChange) {
        pc.removeEventListener('connectionstatechange', this.onPeerStateChange);
      }
      if (this.onGatheringChange) {
        pc.removeEventListener('icegatheringstatechange', this.onGatheringChange);
      }
      if (this.onCandidate) {
        pc.removeEventListener('icecandidate', this.onCandidate);
      }
      if (this.onRemoteTrack) {
        pc.removeEventListener('track', this.onRemoteTrack);
      }
    }
    clearTimeout(this.iceGatheringTimer);
    this.iceGatheringTimer = undefined;
    this.iceGatheringFailed = false;
    this.trackedPc = undefined;
    this.onIceStateChange = undefined;
    this.onPeerStateChange = undefined;
    this.onGatheringChange = undefined;
    this.onCandidate = undefined;
    this.onRemoteTrack = undefined;
  }

  /**
   * Opens a microphone for this call, to change over to. A call whose media
   * is not up yet has nothing to change: it starts with what is chosen then.
   */
  async openInput(constraints: MediaTrackConstraints): Promise<OpenedInput> {
    return this.openStream(() => {
      this.initialInput.supersede();
      return this.runtime.getUserMedia({
        audio: Object.keys(constraints).length > 0 ? constraints : true,
      });
    });
  }

  /**
   * Changes over to the stream an application selection holds. The call
   * takes a clone of it, the way it takes its own acquisition: closing the
   * call stops what the call holds, and never the chosen microphone itself,
   * which outlives its calls.
   */
  async openHeldInput(stream: MediaStream): Promise<OpenedInput> {
    return this.openStream(() => {
      this.initialInput.supersede();
      return Promise.resolve(stream.clone());
    });
  }

  private async openStream(open: () => Promise<MediaStream>): Promise<OpenedInput> {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    if (!sdh?.localMediaStream || typeof sdh.setLocalMediaStream !== 'function' || this.hasEnded()) {
      return { use: () => Promise.resolve(), discard: () => undefined };
    }

    const stream = await open();
    const discard = (): void => stream.getTracks().forEach((track) => track.stop());

    return {
      discard,
      use: async () => {
        if (this.hasEnded()) {
          discard();
          return;
        }
        // Muted before it is sent, not after.
        stream.getAudioTracks().forEach((track) => {
          track.enabled = !this.muted;
        });
        // sip.js closes the one in use once this one has taken its place.
        try {
          await sdh.setLocalMediaStream?.(stream);
          this.initialInput.markReplaced(sdh);
          // The selection stands over what the call was placed or accepted
          // with, for a dialog that a far-end transfer opens later too.
          this.wanted = { ...this.wanted, rtcConstraints: {} };
        } catch (error) {
          discard();
          if (this.hasEnded()) {
            return;
          }
          throw error;
        }
        // A call that ended meanwhile closed what it had then.
        if (this.hasEnded()) {
          discard();
          return;
        }
        this.applyMuteToTracks();
        this.monitor.setStreams(sdh.localMediaStream, sdh.remoteMediaStream);
      },
    };
  }

  /**
   * Plays this call on these devices from now on, all of them at once: the
   * first on the element the call has, the rest on an element each of their
   * own. When one cannot be had, the call goes back to what it had and the
   * failure stands.
   */
  async useOutputs(deviceIds: readonly string[]): Promise<void> {
    const ids = [...deviceIds];
    const el = this.audioElement;
    if (!el || typeof el.setSinkId !== 'function') {
      // There is no element of its own (yet): a later element starts with
      // the choice.
      this.outputIds = ids;
      return;
    }

    const previous = [...this.outputIds];
    const changed = { added: [] as string[], removed: [] as string[] };
    try {
      await this.applyOutputs(el, ids, previous, changed);
      this.outputIds = ids;
    } catch (error) {
      await this.restoreOutputs(el, previous, changed);
      if (!this.hasEnded()) {
        throw error;
      }
    }
  }

  /**
   * Routes the call's elements to these devices, by diffing them: a device
   * that stays keeps its element untouched. What it made and took out is
   * recorded in `changed`, for the way back.
   */
  private async applyOutputs(
    el: HTMLAudioElement,
    ids: string[],
    previous: string[],
    changed: { added: string[]; removed: string[] },
  ): Promise<void> {
    if ((previous[0] ?? '') !== (ids[0] ?? '')) {
      await el.setSinkId(ids[0] ?? '');
    }
    const wanted = ids.slice(1);
    // A device that is still being added is not in `extraOutputs` yet; it is
    // taken out through its pending record so its late resolution cannot play it.
    const held = new Set([...this.extraOutputs.keys(), ...this.pendingExtras.keys()]);
    for (const deviceId of held) {
      if (!wanted.includes(deviceId)) {
        this.removeExtra(deviceId);
        changed.removed.push(deviceId);
      }
    }
    for (const deviceId of wanted) {
      if (!this.extraOutputs.has(deviceId)) {
        await this.addExtra(deviceId);
        changed.added.push(deviceId);
      }
    }
  }

  private async restoreOutputs(
    el: HTMLAudioElement,
    previous: string[],
    changed: { added: string[]; removed: string[] },
  ): Promise<void> {
    for (const deviceId of changed.added) {
      this.removeExtra(deviceId);
    }
    for (const deviceId of changed.removed) {
      this.wireExtra(deviceId);
    }
    try {
      await el.setSinkId(previous[0] ?? '');
    } catch {
      // The speaker the call was on is gone too: there is nothing to go
      // back to.
    }
    this.outputIds = previous;
  }

  // A speaker beyond the first gets an element of its own playing the same
  // media: how the calls split their audio over several devices.
  private async addExtra(deviceId: string): Promise<void> {
    const remote = this.remotePlayback ?? this.remoteStream;
    if (!remote || typeof document === 'undefined' || typeof document.createElement !== 'function') {
      throw new PlaybackError('There is no media to play on another device.', null);
    }

    const element = await this.chooseExtra(deviceId, remote);
    if (!element) {
      return;
    }

    // A route may have committed while the sink was chosen: the new output
    // plays what the others play now.
    const playback = this.remotePlayback ?? remote;
    if (element.srcObject !== playback) {
      element.srcObject = playback;
    }
    const entry = { element, stop: (): void => undefined, playing: false };
    this.extraOutputs.set(deviceId, entry);
    // The element is reported before it is asked to play.
    this.emit('audio', element);
    this.startExtraPlayback(deviceId, entry);
  }

  /**
   * Makes an element on the given device, or returns null when the call ends,
   * the device is removed, or a further addition of the same id replaces it
   * — with a sink that fails while it is being chosen too, so a stale failure
   * never surfaces and never touches the addition that replaced it. A removal
   * or a further addition of the same id bumps the device's version, so a
   * stale element is abandoned rather than played or tracked; the id is
   * recorded as pending, under this addition's version, so a switch taken
   * while the sink is chosen can see and remove it. An addition lifts only
   * its own record: one a further addition of the same id replaced leaves the
   * newer one visible until that is through.
   */
  private async chooseExtra(deviceId: string, remote: MediaStream): Promise<HTMLAudioElement | null> {
    const version = (this.outputVersions.get(deviceId) ?? 0) + 1;
    this.outputVersions.set(deviceId, version);
    this.pendingExtras.set(deviceId, version);

    const element = document.createElement('audio');
    element.srcObject = remote;
    try {
      if (typeof element.setSinkId === 'function') {
        await element.setSinkId(deviceId);
      }
    } catch (error) {
      if (this.pendingExtras.get(deviceId) === version) {
        this.pendingExtras.delete(deviceId);
      }
      SipTransportCall.abandonElement(element);
      // An addition a newer one of the same id replaced is no news: its
      // failure must not surface, or the removal it brings about would
      // invalidate the newer, healthy addition. The newer one answers for
      // the device from here.
      if (this.outputVersions.get(deviceId) !== version) {
        return null;
      }
      throw error;
    }

    if (this.pendingExtras.get(deviceId) === version) {
      this.pendingExtras.delete(deviceId);
    }
    if (this.outputVersions.get(deviceId) !== version || this.hasEnded()) {
      SipTransportCall.abandonElement(element);
      return null;
    }

    return element;
  }

  // Nothing may be left behind: a created element that never joined the call
  // is paused and detached, also when choosing its sink is what failed.
  private static abandonElement(element: HTMLAudioElement): void {
    if (typeof element.pause === 'function') {
      element.pause();
    }
    element.srcObject = null;
  }

  // On the first wiring of the call a speaker that cannot be had is an
  // event, not a rejection: there is no one waiting for it.
  private wireExtra(deviceId: string): void {
    void this.addExtra(deviceId).catch((error: unknown) => {
      this.removeExtra(deviceId);
      if (!this.hasEnded()) {
        this.emit('error', new PlaybackError('Could not select the audio output.', error));
      }
    });
  }

  private removeExtra(deviceId: string): void {
    // A removal invalidates any addition of the same id still in flight,
    // whether or not there is an element to take out yet.
    this.outputVersions.set(deviceId, (this.outputVersions.get(deviceId) ?? 0) + 1);
    this.pendingExtras.delete(deviceId);

    const entry = this.extraOutputs.get(deviceId);
    if (!entry) {
      return;
    }
    this.extraOutputs.delete(deviceId);
    entry.stop();
    entry.playing = false;
    if (typeof entry.element.pause === 'function') {
      entry.element.pause();
    }
    entry.element.srcObject = null;
  }

  private hasEnded(): boolean {
    return this.closedEmitted || this.locallyEnded || this.ignored;
  }

  // Measures the media of an open call, where the browser can.
  private startMonitor(): void {
    const sdh = this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined;
    const connection = sdh?.peerConnection;
    if (connection && typeof connection.getStats === 'function' && !this.hasEnded()) {
      this.monitor.start({
        connection,
        local: sdh.localMediaStream,
        remote: sdh.remoteMediaStream,
        isMuted: () => this.muted,
        isOnHold: () => this.held,
      });
    }
  }

  /** Detaches every remote output and invalidates a processor route in flight. */
  private clearRemoteMedia(): void {
    this.remoteRoute += 1;
    this.stopPlayback?.();
    this.stopPlayback = undefined;
    for (const deviceId of [...this.extraOutputs.keys()]) {
      this.removeExtra(deviceId);
    }
    this.remoteStream = undefined;
    this.remotePlayback = undefined;
    if (this.audioElement) {
      this.pauseElement(this.audioElement);
      this.audioElement.srcObject = null;
      this.audioElement = undefined;
    }
  }

  private cleanupMediaHandlers(): void {
    this.initialInput.close();
    this.videoTrack?.stop();
    this.videoTrack = undefined;
    this.recoveryPending = false;
    this.monitor.stop();
    // The end of the media is the end of the samples: the rest is
    // published, as a close of the media handler does.
    void this.publishMetrics();
    this.clearIceRestart();
    this.cleanupIceListener();
    this.clearRemoteMedia();
  }

  private onIncomingMessage(message: Message): void {
    void message.accept().catch(() => undefined);

    if (this.locallyEnded || this.ignored) {
      return;
    }

    this.emit('messageReceived', readMessage(message.request));
  }

  private async sendDtmfInfo(session: Session, digit: string): Promise<void> {
    await this.request((requestDelegate) =>
      session.info({
        requestOptions: {
          body: {
            contentDisposition: 'render',
            contentType: 'application/dtmf-relay',
            content: `Signal=${digit}\r\nDuration=100`,
          },
        },
        requestDelegate,
      }),
    );
  }

  private applyMuteToTracks(): void {
    const enabled = !this.silenced();
    for (const track of sentAudio(this.session?.sessionDescriptionHandler as MediaCapableSdh | undefined)) {
      track.enabled = enabled;
    }
  }

  private emitOpen(): void {
    if (this.hasEnded()) {
      return;
    }
    this.playbackAllowed = true;
    this.wireMediaHandlers();
    this.applyMuteToTracks();
    if (!this.openEmitted) {
      this.openEmitted = true;
      this.emit('open');
      this.startMonitor();
      this.replayMediaState();
      // Digits and messages that arrived while the call rang go out now, in
      // the order they arrived. Their promises settle as each is sent.
      void this.flushPending();
    }
  }

  /**
   * Sends what arrived while the call rang, or while a far-end transfer had
   * no dialog to send it in, in order, once the dialog is established. A
   * transfer that begins mid-drain stops it, and its outcome drains the rest.
   */
  private async flushPending(): Promise<void> {
    if (this.flushing) {
      return;
    }
    this.flushing = true;
    while (this.pending.length > 0 && !this.hasEnded() && String(this.session?.state) === SIP_STATE.Established) {
      const [entry] = this.pending;
      // Each queued send resolves or rejects its own waiter and never
      // throws: a failure of one must not lose the ones behind it. An entry
      // leaves the queue only once its run has settled, so a call that ends
      // mid-drain fails its waiter in settlePending exactly like one that
      // was never reached.
      await entry.run().catch(() => undefined);
      this.pending.shift();
    }
    this.flushing = false;
  }

  /** Fails every waiter of what was queued while the call rang. */
  private settlePending(): void {
    const lost = voiceMLError(ErrorCode.SignalingConnectionError, 'The call ended before what was queued while it rang could be sent.');
    for (const { reject } of this.pending.splice(0)) reject(lost);
  }

  private emitClosed(end: TransportCallEnd): void {
    if (this.closedEmitted) {
      return;
    }
    this.referral = undefined;
    this.clearIceRestart();
    this.cancelAnswerDeadlines();
    clearTimeout(this.signallingTimer);
    this.monitor.stop();
    this.closedEmitted = true;
    // What was queued while the call rang is never sent: its waiters settle
    // with the failure. The public Call reports nothing for a call that is
    // already over.
    this.settlePending();
    this.onTerminated?.();
    this.emit('closed', end);
  }
}
