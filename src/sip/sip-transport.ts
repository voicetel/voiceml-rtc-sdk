// SIP-over-WebSocket transport implemented on sip.js 0.21.2.
//
// Owns the UserAgent, Registerer, reconnection backoff, browser online /
// visibility wake hooks, codec negotiation, ICE configuration, and the
// per-request access-token digest authentication hook.
//
// No socket is opened on construction or on updateToken(): a connection is
// established lazily on the first register() or connect().

import type {
  Core,
  Invitation,
  Message,
  Registerer,
  Session,
  SessionDescriptionHandler,
  SessionDescriptionHandlerFactory,
  SessionDescriptionHandlerModifier,
  SessionDescriptionHandlerOptions,
  UserAgent,
  UserAgentOptions,
} from 'sip.js' with { 'resolution-mode': 'import' };
import { Emitter } from '../emitter.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, asVoiceMLError, isMicrophoneError, isVoiceMLError, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import { Logger } from '../logger.js';
import { MediaRuntime } from '../media/runtime.js';
import { buildPushContactParams } from '../push/contact-params.js';
import { PushContact } from '../push/push-contact.js';
import { claimTabContact, type TabContact } from './contact-identity.js';
import { BridgeClaimQueue, captureBridgeClaim } from '../push/bridge-claims.js';
import { PushWakeController, parsePushNotification } from '../push/wake-controller.js';
import type { PushAdapter, PushNotification, PushRegistration } from '../push/types.js';
import type { AcceptOptions } from '../types.js';
import type {
  Transport,
  TransportCapabilities,
  TransportEvents,
  TransportTexting,
  TransportUpdateOptions,
} from '../transport.js';
import { VERSION } from '../version.js';
import {
  installTokenAuthentication,
  mapRegisterResponseError,
  mapSipResponseError,
  requireMembers,
  resolveTokenCredentials,
} from './auth.js';
import type { CredentialsResolver, SipCredentials } from './auth.js';
import { logCall } from './call-log.js';
import { DEFAULT_CODEC_PREFERENCES, createCodecModifier, limitAverageBitrate } from './codecs.js';
import { supportIceRestart } from './ice-restart.js';
import { Liveness } from './liveness.js';
import { PlaybackError } from './playback.js';
import { EndpointEvents } from '../endpoint-events.js';
import { decodeToken, directIdentity } from '../token.js';
import { SipTransportCall, DIRECT_HEADER, encodeParamHeaders, RECONNECT_HEADER } from './sip-call.js';
import { decodeConnectToken } from '../connect-token.js';
import type { ConnectTokenEnvelope } from '../connect-token.js';
import type { SipCallMediaConfig } from './sip-call.js';
import { RegistrationPolicy } from './registration-policy.js';
import { RuntimeSessionDescriptionHandler } from './runtime-session-description-handler.js';
import { OwnDomain } from './own-domain.js';
import { SipSubscriptions } from './subscriptions.js';

type SipModule = typeof import('sip.js', { with: { 'resolution-mode': 'import' } });
let cachedSipModule: Promise<SipModule> | undefined;

function loadSipModule(): Promise<SipModule> {
  // One that fails, as a chunk that is fetched while the network is down, is
  // forgotten, so that the next attempt to connect loads it anew. It counts
  // as a connection that could not be opened, which is waited for.
  cachedSipModule ??= import('sip.js').catch((error: unknown) => {
    cachedSipModule = undefined;
    throw voiceMLError(ErrorCode.SignalingConnectionClosed, 'The SIP library could not be loaded.', error);
  });
  return cachedSipModule;
}

/**
 * A call is set up without any: the media server has a public address and
 * learns the client's from its checks. An ICE restart is another matter. When
 * the called side restarts in Firefox, the media server has to be told an
 * address it can reach, or the audio is lost about half of the time. See
 * ice-restart.ts.
 */
export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const DEFAULT_REGISTER_EXPIRES = 600;
// The backoff: 0.1 s, doubled each time up to 20 s, and each
// delay up to 40 percent longer or shorter.
const DEFAULT_RECONNECT_MIN_MS = 100;
const DEFAULT_RECONNECT_MAX_MS = 20_000;
const RECONNECT_JITTER = 0.4;
/** The longest delay while a call waits and maxCallSignalingTimeoutMs is not over. */
const CALL_RECONNECT_MAX_MS = 1_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 10_000;
/** How long destroy() waits for the registrar to let the registration go. */
const UNREGISTER_DEADLINE_MS = 1_500;
/** How long a restored page waits for its intentional old close before replacing it anyway. */
const SUSPEND_CLOSE_TIMEOUT_MS = 1_000;
const DEFAULT_DTMF_PAUSE_MS = 500;
/** sip.js waits 5000 ms, which is the delay of every call where STUN is blocked. */
const DEFAULT_ICE_GATHERING_TIMEOUT_MS = 2_000;
/**
 * How long a hangup is kept for signalling to come back. After that the
 * platform has ended the call for want of media.
 */
const UNSENT_LIFETIME_MS = 60_000;
const DEFAULT_OUTGOING_TARGET = 'client';
/**
 * How long a call may ring here before sip.js declines it by itself, in
 * seconds. When to give up is the caller's to say, and the platform's, where
 * a <Dial> rings for 600 seconds at most. sip.js would give up after 60.
 */
const NO_ANSWER_TIMEOUT_S = 660;
/** The platform answers a text after it tried the recipient, which can take it several seconds. */
const TEXT_ANSWER_TIMEOUT_MS = 15_000;
/** Names the domain the registrar keeps a device under that registered on its account's own name. */
const DOMAIN_HEADER = 'X-VoiceML-Domain';
const EDGE_HEADER = 'X-VoiceML-Edge';
const HOME_HEADER = 'X-VoiceML-Home';
const EDGE_HINT_HEADER = 'X-VoiceML-Edge-Hint';

function domainNamed(header: string | undefined): string | undefined {
  const domain = header?.trim().toLowerCase();
  return domain && /^[a-z\d-]+(\.[a-z\d-]+)+$/.test(domain) ? domain : undefined;
}

function routeNamed(header: string | undefined): string | undefined {
  const name = header?.trim().toLowerCase();
  return name && /^[a-z\d](?:[a-z\d.-]{0,126}[a-z\d])?$/i.test(name) ? name : undefined;
}

function sanitizedEdgeHint(value: unknown): string | undefined {
  const entries = Array.isArray(value) ? value : [value];
  const hint = entries
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().replace(/[^a-z\d_-]/gi, '?').slice(0, 64))
    .filter(Boolean)
    .join(',')
    .slice(0, 160);
  return hint || undefined;
}
function mediaRuntimeOf(options: SipTransportOptions): MediaRuntime {
  return options.mediaRuntime ?? new MediaRuntime();
}

/** How long a REGISTER may go unanswered before the connection is checked. */
const REGISTER_ANSWER_MS = 10_000;

/**
 * Configuration for SipTransport.
 */
export interface SipTransportOptions {
  /**
   * Secure WebSocket URI of the SIP edge. Defaults to port 8443 of a
   * `*.vml.voice.tel` domain, whose name leads to the nearest node. Any
   * other domain needs it.
   */
  server?: string | undefined;

  /** Opaque Twilio-compatible edge hint; it never selects or constructs a route. */
  edge?: string | string[] | undefined;

  /** Send the sanitized hint for debugging on REGISTER/INVITE. Default false. */
  reportEdgeHint?: boolean | undefined;

  /** SIP registrar domain for this client (e.g. `example.vml.voice.tel`). */
  domain: string;

  /**
   * Maps the raw access token to SIP digest credentials.
   * Defaults to `resolveTokenCredentials` (`grants.identity` + token as password).
   */
  credentials?: CredentialsResolver | undefined;

  /** Optional mobile push bridge used for RFC 8599 registration and wake recovery. */
  push?: PushAdapter | undefined;

  /** ICE servers passed to WebRTC peer connections. Defaults to public STUN. */
  iceServers?: readonly RTCIceServer[] | undefined;

  /**
   * How long a call waits for its ICE candidates before it is sent with
   * those there are, in milliseconds. It waits this long only where a server
   * of `iceServers` does not answer. Defaults to 2000.
   */
  iceGatheringTimeoutMs?: number | undefined;

  /**
   * Preferred audio codecs in priority order. The others the browser has
   * follow. Defaults to `['pcmu', 'opus']`; pass
   * `['opus', 'pcmu']` to put Opus first.
   */
  codecPreferences?: readonly string[] | undefined;

  /**
   * The only audio codecs to offer and to answer with, in the order of
   * `codecPreferences`. CN and telephone-event stay. Defaults to all the
   * browser has.
   */
  codecs?: readonly string[] | undefined;

  /**
   * The average bitrate at which the far side is asked to send Opus at most,
   * in bits a second, from 6000 to 510000. Any other value is ignored.
   */
  maxAverageBitrate?: number | undefined;

  /**
   * Marks the audio of calls as high priority on the network: the
   * `dscp` option. Defaults to `true`.
   */
  dscp?: boolean | undefined;

  /** SIP REGISTER expiration interval in seconds. Defaults to 600. */
  registerExpires?: number | undefined;

  /** Initial reconnect backoff delay in milliseconds. Defaults to 100. */
  reconnectMinMs?: number | undefined;

  /** Maximum reconnect backoff delay in milliseconds. Defaults to 20000. */
  reconnectMaxMs?: number | undefined;

  /** Make each retry up to 40 percent earlier or later than its backoff. Defaults to true. */
  reconnectJitter?: boolean | undefined;

  /**
   * For how long after its connection drops a call has it retried at least
   * once a second, in milliseconds. After that the delay grows up to
   * `reconnectMaxMs`, as it does without a call. Defaults to 0.
   */
  maxCallSignalingTimeoutMs?: number | undefined;

  /**
   * After how long without a message the platform is asked whether the
   * signalling connection still works, in milliseconds. One that does not
   * answer within 5 seconds is given up and opened again. The connection is
   * also checked whenever the browser comes online or the page is shown
   * again. Zero turns the interval off, and not those checks. Defaults to
   * 10000.
   */
  keepAliveIntervalMs?: number | undefined;

  /** Pause duration for `w` in sendDigits(), in milliseconds. Defaults to 500. */
  dtmfPauseMs?: number | undefined;

  /** Application name included in EndpointEvents publisher metadata. */
  appName?: string | undefined;

  /** Application version included in EndpointEvents publisher metadata. */
  appVersion?: string | undefined;

  /**
   * Explicit custom HTTPS EndpointEvents URL. Hosted VoiceML metadata is
   * restricted to voiceml.voicetel.com; when set, setup metadata cannot replace it.
   */
  endpointEventsUrl?: string | undefined;

  /** SIP User-Agent header value. It is refused when it holds a control character, such as a line break. */
  userAgentString?: string | undefined;

  /**
   * Optional custom sip.js Transport constructor (used in tests to inject an
   * in-memory WebSocket / fake registrar without opening a network socket).
   */
  transportConstructor?: UserAgentOptions['transportConstructor'] | undefined;

  /** Optional extra options forwarded to sip.js's transportConstructor. */
  transportOptions?: Record<string, unknown> | undefined;

  /**
   * Optional custom sip.js SessionDescriptionHandlerFactory (used in tests
   * or custom WebRTC environments).
   */
  sessionDescriptionHandlerFactory?: SessionDescriptionHandlerFactory | undefined;

  /** @internal Device supplies its isolated media runtime here. */
  mediaRuntime?: MediaRuntime | undefined;
}

// Every name in the platform's zone resolves to its nearest node, whose
// certificate covers the name and which takes secure WebSockets on this port.
function defaultServer(domain: string): string | undefined {
  return /^[a-z0-9-]+\.vml\.voice\.tel$/i.test(domain) ? `wss://${domain}:8443` : undefined;
}

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_NAME = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`, 'i');

function hostName(domain: unknown): string {
  const name = typeof domain === 'string' ? domain.trim() : '';
  if (name === '') {
    throw new InvalidArgumentError('SipTransport requires a non-empty `domain`.');
  }
  if (name.length > 253 || !HOST_NAME.test(name)) {
    throw new InvalidArgumentError(`SipTransport requires a \`domain\` that is a host name, such as example.vml.voice.tel: ${JSON.stringify(domain)}`);
  }
  return name;
}

// It goes into every request as it is: a line break would add a header.
function userAgentHeader(value = `VoiceML-RTC-SDK/${VERSION}`): string {
  if (/\p{Cc}/u.test(value)) {
    throw new InvalidArgumentError('SipTransport requires a `userAgentString` without control characters.');
  }
  return value;
}

type DurationOption =
  | 'registerExpires'
  | 'reconnectMinMs'
  | 'reconnectMaxMs'
  | 'dtmfPauseMs'
  | 'keepAliveIntervalMs'
  | 'maxCallSignalingTimeoutMs'
  | 'iceGatheringTimeoutMs';

/** The subset of options that are lengths of time, for `duration`. */
type DurationOptions = { [K in DurationOption]?: number | undefined };

/** An option that is a length of time, or its default when it was not given. */
function duration(options: DurationOptions, name: DurationOption, usual: number): number {
  const value = options[name] ?? usual;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidArgumentError(`SipTransport option \`${name}\` must be a positive number: ${String(value)}`);
  }
  return value;
}

/** A length of time for which zero has a meaning. */
function durationOrZero(options: DurationOptions, name: DurationOption, usual: number): number {
  return (options[name] ?? usual) === 0 ? 0 : duration(options, name, usual);
}

/**
 * Whether a connection broke, for which the SDK raises an error, and was
 * not closed by the platform in good order, for which it raises none. sip.js
 * gives the WebSocket's close code in the text alone.
 */
function brokeOff(error: Error): boolean {
  const code = /\(code: (\d+)\)/.exec(error.message)?.[1];
  return code === undefined || code === '1006' || code === '1015';
}

/**
 * The longest a registrar is left alone for. A timer takes no more than 2^31-1
 * milliseconds, and one given more fires at once.
 */
const MAX_RETRY_AFTER_MS = 3_600_000;

/** The wait a refusal asks for, in milliseconds, if it does. */
function retryAfter(header: string | undefined): number | undefined {
  const seconds = Number.parseInt(header ?? '', 10);
  return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
}

function secureServer(server: string | undefined): string {
  if (typeof server !== 'string' || !server.trim()) {
    throw new InvalidArgumentError('SipTransport requires a non-empty `server` WebSocket URL for a domain outside vml.voice.tel.');
  }
  try {
    if (/^wss:\/\//i.test(server) && new URL(server).protocol === 'wss:') return server;
  } catch {
    // Report malformed URLs through the SDK's argument error.
  }
  throw new InvalidArgumentError('SipTransport requires a secure wss:// server URL.');
}

// The address an INVITE goes to, always at this client's own domain. A call
// runs the application of the token, which reads `To` from the parameters:
// the address does not route it, whatever the target looks like. One at
// another domain would be refused at the edge as a scanner's.
function makeTargetUri(
  sip: SipModule,
  target: string,
  domain: string,
): ReturnType<SipModule['UserAgent']['makeURI']> {
  // The URI is parsed with a user part that is known to parse, and the
  // target is set on it. sip.js keeps a parsed user part decoded and decodes
  // it again when it writes the URI, so a target with a literal percent sign
  // would not survive being parsed; one that is set escaped is decoded once.
  const uri = sip.UserAgent.makeURI(`sip:target@${domain}`);
  if (uri) {
    try {
      // sip.js writes a colon as it is, and an address has room for one: what
      // follows it is the password. An address with two is read by nobody.
      uri.user = encodeURIComponent(target.split(':').length > 2 ? DEFAULT_OUTGOING_TARGET : target);
    } catch {
      // Half of a surrogate pair, which has no encoding.
      return undefined;
    }
  }
  return uri;
}

/** The caller's display name on a direct call, never a header or identity. */
function directCallingName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const printable = Array.from(raw).filter(character => {
    const code = character.codePointAt(0)!;
    return code > 31 && code !== 127 && character !== '"' && character !== '\\';
  }).join('');
  const name = Array.from(printable.trim().split(/\s+/).join(' ')).slice(0, 64).join('').trim();
  // Match the Voice Application: one visible character is not a usable display
  // name, so the extension alone remains in From.
  return Array.from(name).length < 2 ? undefined : name;
}

/** Who an INVITE is addressed to. A direct call is routed by that address, which names the client alone. */
function targetOf(call: SipTransportCall, params: Record<string, string>): { target: string; direct: boolean } {
  const client = call.direct ? directIdentity(params.To) : undefined;
  return { target: client ?? (params.To || DEFAULT_OUTGOING_TARGET), direct: client !== undefined };
}

/** The headers an INVITE carries about the call itself. */
function callHeaders(call: SipTransportCall, direct: boolean): string[] {
  const headers: string[] = [];
  if (call.outboundConnectionId) {
    headers.push(`X-VoiceML-Outbound-Connection-Id: ${call.outboundConnectionId}`);
  }
  if (direct) {
    headers.push(`${DIRECT_HEADER}: true`);
  }
  if (call.reconnect) {
    headers.push(`${RECONNECT_HEADER}: ${call.reconnect}`);
  }
  return headers;
}

/** The least wait before a kept registration is refreshed, however little time it has left. */
const KEEP_REGISTRATION_MIN_MS = 1_000;

/**
 * Whether sip.js has a REGISTER of this registerer unanswered: one the
 * transport sent, or the periodic refresh sip.js sends by itself.
 */
function isWaiting(registerer: Registerer): boolean {
  return (registerer as unknown as { waiting?: boolean }).waiting === true;
}

/**
 * The registration lifetime the registrar granted, from the Contact header of
 * its accepted answer (`<sip:…>;expires=60`). Undefined
 * when the answer carries none.
 */
export function grantedExpiryFrom(contact: string | undefined): number | undefined {
  const seconds = Number(contact?.match(/;\s*expires\s*=\s*(\d+)/i)?.[1]);
  // A binding granted for no time is no grant: refreshing by it would repeat
  // the REGISTER at once, forever.
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** The user part of a Contact value's URI: "abc" of `"Bob" <sip:abc@host>;expires=60`. */
function contactUser(contact: string): string | undefined {
  const unquoted = contact.replace(/"(?:[^"\\]|\\.)*"/g, '');
  return /sips?:([^@>;\s]+)@/i.exec(unquoted)?.[1];
}

/**
 * The lifetime granted to this user agent's own binding. A registrar answers
 * with every binding of the address — the other devices of the same user
 * too — so the Contact is picked as sip.js picks it, by the user of its URI.
 * When none is ours, the shortest grant listed is the safe one.
 */
export function grantedExpiryFor(contacts: readonly string[], user: string | undefined): number | undefined {
  const own = user === undefined ? undefined : contacts.find((entry) => contactUser(entry) === user);
  if (own !== undefined) {
    return grantedExpiryFrom(own);
  }
  const grants = contacts.map(grantedExpiryFrom).filter((seconds): seconds is number => seconds !== undefined);
  return grants.length > 0 ? Math.min(...grants) : undefined;
}

interface WaitingChange {
  addListener(listener: () => void, options?: { once: boolean }): void;
  removeListener(listener: () => void): void;
}

/** Raised when a registerer sends a REGISTER, and when one is settled. */
function waitingChange(registerer: Registerer): WaitingChange {
  return (registerer as unknown as { waitingChange: WaitingChange }).waitingChange;
}

/**
 * Has a registerer leave its contact at the registrar and do nothing more.
 * dispose() would unregister, and stopping the user agent leaves the timers of
 * the refresh running, which a page the browser brings back would go on with.
 */
function abandonRegistration(registerer: Registerer): void {
  (registerer as unknown as { clearTimers: () => void }).clearTimers();
}

/** Resolves once the REGISTER a registerer has unanswered is settled. */
function settled(registerer: Registerer): Promise<void> {
  if (!isWaiting(registerer)) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    waitingChange(registerer).addListener(resolve, { once: true });
  });
}

/**
 * Clears any Authorization / Proxy-Authorization header cached on sip.js's
 * long-lived Registerer request message so the next REGISTER or un-REGISTER
 * is freshly challenged and authenticated with the current access token.
 */
function clearRegistererAuthHeaders(registerer: Registerer | undefined): void {
  const req = (registerer as unknown as { request?: { headers?: Record<string, unknown> } } | undefined)?.request;
  if (req?.headers) {
    delete req.headers.Authorization;
    delete req.headers['Proxy-Authorization'];
  }
}

/**
 * Unregisters a registerer for the last time. A REGISTER still unanswered
 * is waited for first: it may yet bind the contact.
 */
async function releaseRegistration(registerer: Registerer): Promise<void> {
  await settled(registerer);
  if (String(registerer.state) !== 'Registered') {
    return;
  }

  clearRegistererAuthHeaders(registerer);
  await new Promise<void>((resolve, reject) => {
    registerer
      .unregister({ requestDelegate: { onAccept: () => resolve(), onReject: () => resolve() } })
      .catch(reject);
  });
}

export class SipTransport extends Emitter<TransportEvents> implements Transport {
  /** The platform's SIP signalling supports camera video, hold re-INVITEs, concurrent dialogs, take-over handoff, event subscriptions and publishing. */
  readonly capabilities: TransportCapabilities = Object.freeze({
    video: true,
    hold: true,
    multiCall: true,
    mediaHandoff: true,
    deviceHandoff: true,
    subscriptions: true,
    publish: true,
  });

  private readonly server: string;
  private readonly defaultDomain: string;
  private readonly mediaRuntime: MediaRuntime;
  private edgeHint: unknown;
  private reportEdgeHint: boolean;
  private edgeValue: string | undefined;
  private homeValue: string | undefined;
  private readonly resolveCredentials: CredentialsResolver;
  private readonly iceServers: RTCIceServer[];
  private readonly iceGatheringTimeoutMs: number;
  /** The only codecs to offer, given at construction; kept to rebuild the modifier. */
  private readonly codecs: readonly string[] | undefined;
  private codecModifier: SessionDescriptionHandlerModifier;
  private maxAverageBitrate: number | undefined;
  /** Whether the audio of calls from now on is marked high priority. */
  private dscp: boolean;
  /** The microphone constraints and the speaker of calls from now on. */
  private inputConstraints: MediaTrackConstraints = {};
  /** The stream an application selection holds; calls are given clones of it. */
  private selectedInput: MediaStream | undefined;
  /**
   * Every input change asked for, in turn. Initial acquisition waits for the
   * last, then reads inputConstraints afresh.
   */
  private inputChange: Promise<void> = Promise.resolve();
  private outputDeviceIds: readonly string[] = [];
  private readonly registerExpires: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reconnectJitter: boolean;
  private maxCallSignalingTimeoutMs: number;
  private readonly dtmfPauseMs: number;
  private readonly userAgentString: string;
  private readonly transportConstructor: UserAgentOptions['transportConstructor'] | undefined;
  private readonly extraTransportOptions: Record<string, unknown> | undefined;
  private readonly sessionDescriptionHandlerFactory: SessionDescriptionHandlerFactory | undefined;
  private pushController: PushWakeController | undefined;
  /** Client-notification bridge claims not yet constructed on an authenticated REGISTER. */
  private readonly bridgeClaims = new BridgeClaimQueue();
  /** Only this exchange may consume a claim; persistent/periodic REGISTERs never do. */
  private bridgeRegisterer: Registerer | undefined;
  private pushStartup: Promise<void> | undefined;
  private releasePushStartup: (() => void) | undefined;
  private readonly calls = new Set<SipTransportCall>();
  /** Why the socket could not be opened, until the calls have been told. */
  private unopened: VoiceMLError | undefined;
  /** Failures that raise no error: attempts the SDK gave up itself, and what was raised already. */
  private readonly silentFailures = new WeakSet<VoiceMLError>();
  /** What calls could not send while signalling was down, oldest first. */
  private unsent: Array<{ send: () => void; until: number; termination?: boolean }> = [];

  // Silent until a Device gives its own.
  private log = new Logger('SipTransport', 'silent');
  private sipLog = this.log.named('sip.js');
  private token = '';
  /** A token for another identity, kept until the calls of this one are over. */
  private waitingToken: string | undefined;
  private currentCredentials: SipCredentials | undefined;
  /** The credentials of user agents given up for another identity, to unregister with. */
  private readonly retired = new WeakMap<UserAgent, SipCredentials>();
  /** User agents given up for another identity, still reconnecting to flush their dialog terminations. */
  private readonly retiring = new Set<UserAgent>();
  /** Ends each agent that is being retired, ahead of its time. */
  private readonly retirements = new Set<() => void>();
  /** The dialog terminations (BYE/CANCEL/refusal) a retiring user agent still owes, per agent. */
  private readonly retiringTerminations = new Map<UserAgent, Array<{ send: () => void; until: number }>>();
  private sip: SipModule | undefined;
  private userAgent: UserAgent | undefined;
  private contact: PushContact | undefined;
  /** The address this tab keeps across a reload, once it is settled, and the settling of it. */
  private tabContact: TabContact | undefined;
  private contactClaim: Promise<void> | undefined;
  /** Counts the times the address was let go, so that a claim that was under way then is not kept. */
  private contactReleases = 0;
  private registerer: Registerer | undefined;
  private startPromise: Promise<void> | undefined;
  /** The intentional close that every resume/open must wait for first. */
  private closeBeforeResume: Promise<void> | undefined;
  /** Cancel the bounded waits above when the transport is destroyed. */
  private readonly closeWaiters = new Set<(error: VoiceMLError) => void>();
  /**
   * The socket-open generation: bumped when a suspension, an identity change
   * or a destroy invalidates an open in flight, so an obsolete open cannot
   * report a fault or clear the promise a newer one owns.
   */
  private socketGeneration = 0;
  /** The generation the current startPromise belongs to. */
  private startGeneration = 0;
  private registerPromise: Promise<void> | undefined;
  private reregisterQueued = false;
  /** How many calls of register() await the REGISTER under way: each reports its failure. */
  private registerCalls = 0;
  /** The register() calls under way. */
  private patientRegisters = 0;
  /** Whoever waits for a connection, which the reconnect opens. */
  private readonly connectionWaiters: Array<{ resolve: () => void; reject: (error: VoiceMLError) => void }> = [];
  private abandonRegister: ((error: VoiceMLError) => void) | undefined;
  /** The refusal of a token that had been replaced by then. */
  private staleRefusal: VoiceMLError | undefined;
  /** What a REGISTER failed with whose connection was lost. */
  private dropped: VoiceMLError | undefined;
  private reconnecting = false;

  private wantRegistered = false;
  /** The REGISTER wanted was refused, and none follows by itself. */
  private registerGivenUp = false;
  /** What waits for the answer to the REGISTER: the subscriptions and the publication. */
  private registrationWaiters: Array<() => void> = [];
  private readonly registrationPolicy = new RegistrationPolicy();
  private registered = false;
  /** The device's own domain, and the name the registrar keeps it under when it is not the one it registered on. */
  private readonly ownDomain = new OwnDomain();
  /** Text messages outside a call. */
  readonly texting: TransportTexting = this.createTexting();
  /** Event subscriptions and the publication, each on the connection and with the token in force. */
  readonly subscriptions: SipSubscriptions;
  private registeredAt = 0;
  /** The lifetime the registrar granted the latest registration, when its answer said one. */
  private grantedExpires: number | undefined;
  private keepTimer: ReturnType<typeof setTimeout> | undefined;
  /** What settles each unregister() under way, when its answer cannot come any more. */
  private readonly unregistering = new Set<() => void>();
  /** `registering` was raised, and what came of it was not yet. */
  private restoring = false;
  /** The page is in the back/forward cache: no connection is opened. */
  private suspended = false;
  private destroyed = false;
  private readonly liveness: Liveness;
  private readonly events: EndpointEvents;
  /**
   * The audio helper's remote processing, set by the Device once its audio
   * helper exists. Absent for a transport used without one, or where the
   * browser has no media devices.
   */
  remoteStreamProcessor?: ((stream: MediaStream) => Promise<MediaStream>) | undefined;
  /**
   * The audio helper's call-time capture, set by the Device once its audio
   * helper exists: called as a call is about to open its microphone with no
   * stream held, so a local processor can open the default microphone
   * through itself first. What it starts is the
   * pending input change the call's capture waits for.
   */
  localInputOpener?: (() => void) | undefined;
  /** Why this transport closed the socket itself. */
  private socketFault: Error | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs: number;
  /** When the registrar asked to be left alone until. It holds back the REGISTER alone. */
  private registerNotBefore = 0;
  /** Whether the reconnect that is due waits for that, and nothing else needs the socket. */
  private waitsToRegister = false;
  /** When the connection was lost that is not back yet. */
  private lostAt: number | undefined;
  private onWindowOnline: (() => void) | undefined;
  private onVisibilityChange: (() => void) | undefined;

  constructor(options: SipTransportOptions) {
    super();

    this.defaultDomain = hostName(options?.domain);
    this.server = secureServer(options.server === undefined ? defaultServer(this.defaultDomain) : options.server);
    this.mediaRuntime = mediaRuntimeOf(options);
    this.edgeHint = options.edge;
    this.reportEdgeHint = options.reportEdgeHint === true;
    this.resolveCredentials = options.credentials ?? resolveTokenCredentials;
    this.iceServers = [...(options.iceServers ?? DEFAULT_ICE_SERVERS)];
    this.codecs = options.codecs;
    this.codecModifier = createCodecModifier(options.codecPreferences ?? DEFAULT_CODEC_PREFERENCES, options.codecs);
    this.maxAverageBitrate = options.maxAverageBitrate;
    this.dscp = options.dscp ?? true;
    this.registerExpires = duration(options, 'registerExpires', DEFAULT_REGISTER_EXPIRES);
    this.reconnectMinMs = duration(options, 'reconnectMinMs', DEFAULT_RECONNECT_MIN_MS);
    this.reconnectMaxMs = duration(options, 'reconnectMaxMs', DEFAULT_RECONNECT_MAX_MS);
    this.reconnectJitter = options.reconnectJitter ?? true;
    this.maxCallSignalingTimeoutMs = durationOrZero(options, 'maxCallSignalingTimeoutMs', 0);
    this.dtmfPauseMs = duration(options, 'dtmfPauseMs', DEFAULT_DTMF_PAUSE_MS);
    this.iceGatheringTimeoutMs = duration(options, 'iceGatheringTimeoutMs', DEFAULT_ICE_GATHERING_TIMEOUT_MS);
    this.userAgentString = userAgentHeader(options.userAgentString);
    this.transportConstructor = options.transportConstructor;
    this.extraTransportOptions = options.transportOptions;
    this.sessionDescriptionHandlerFactory = options.sessionDescriptionHandlerFactory;
    this.reconnectDelayMs = this.reconnectMinMs;
    this.liveness = new Liveness({
      intervalMs: durationOrZero(options, 'keepAliveIntervalMs', DEFAULT_KEEP_ALIVE_INTERVAL_MS),
      ask: () => this.askPlatform(),
      silent: () => this.giveUpSocket(),
    });
    this.events = new EndpointEvents(
      () => this.token,
      this.log.named('EndpointEvents'),
      Date.now,
      options.endpointEventsUrl,
      { appName: options.appName, appVersion: options.appVersion, dscp: () => this.dscp },
    );
    this.subscriptions = new SipSubscriptions({
      agent: () => (this.sip && this.userAgent ? { sip: this.sip, ua: this.userAgent } : undefined),
      connect: () => this.connectRegistered(),
      ownAddress: () => this.textAddress(),
      ownDomain: () => this.ownDomain.lasting(this.currentCredentials?.domain ?? this.defaultDomain),
      log: () => this.log.named('Subscriptions'),
      suspended: () => this.suspended,
      destroyed: () => this.destroyed,
    });
    if (options.push) {
      this.ensurePushController(options.push);
    }
  }

  /** Manual Client Call Notifications need no RFC 8599 adapter. */
  private ensurePushController(adapter?: PushAdapter): PushWakeController {
    if (this.pushController) return this.pushController;
    const subscribed: PushAdapter | undefined = adapter && typeof adapter.onNotification === 'function'
      ? {
          // Delegate instead of spreading: class-based adapters keep their
          // prototype methods and their private `this` state.
          getRegistration: () => adapter.getRegistration(),
          ...(typeof adapter.onTokenChange === 'function'
            ? { onTokenChange: (listener: (registration: PushRegistration | null) => void) => adapter.onTokenChange!(listener) }
            : {}),
          onNotification: () => adapter.onNotification!((payload) => this.handlePushNotification(payload)),
        }
      : adapter;
    const controller = new PushWakeController({
      adapter: subscribed ?? { getRegistration: () => null },
      onWake: () => this.register(),
      onAnonymousWakeConsumed: (notification) => this.bridgeClaims.dropWake(notification),
      onRegistrationChange: () => this.onPushRegistrationChange(),
      onError: (error) => {
        if (!this.destroyed) {
          this.emit('error', asVoiceMLError(error, ErrorCode.TransportError));
        }
      },
    });
    controller.on('incomingPush', (notification) => this.emit('incomingPush', notification));
    controller.on('callEndedPush', (notification) => this.emit('callEndedPush', notification));
    controller.on('wakeTimeout', (notification) => {
      this.bridgeClaims.dropWake(notification);
      this.emit('wakeTimeout', notification);
    });
    this.pushController = controller;
    return controller;
  }

  setLogger(logger: Logger): void {
    this.log = logger.named('SipTransport');
    this.sipLog = logger.named('sip.js');
    this.events.setLogger(logger.named('EndpointEvents'));
  }

  /** The identity of the credentials in use: not yet that of a token that waits for a call to end. */
  get identity(): string | undefined {
    return this.currentCredentials?.identity;
  }

  get edge(): string | null {
    return this.edgeValue ?? null;
  }

  get home(): string | null {
    return this.homeValue ?? this.ownDomain.named ?? this.currentCredentials?.domain ?? null;
  }

  /** Forwards a host push payload, including an unchanged Client Call Notification. */
  handlePushNotification(payload: unknown): PushNotification | null {
    if (this.destroyed) return null;
    const parsed = parsePushNotification(payload);
    if (!parsed) return null;
    const claim = captureBridgeClaim(payload, this.token, this.currentCredentials?.identity);
    if (parsed.type === 'incoming_call' && claim && this.bridgeClaims.has(claim.token)) {
      // Suppress another wake cycle and any replay, but never swallow a
      // call_ended notification merely because it also carries the token.
      return parsed;
    }
    const handled = this.ensurePushController().handleNotificationDetailed(payload);
    if (!handled) return null;
    this.dropEndedClaim(handled.notification);
    if (claim && handled.wake) this.bridgeClaims.add(claim, handled.wake);
    return handled.notification;
  }

  private dropEndedClaim(notification: PushNotification): void {
    if (notification.type === 'call_ended') this.bridgeClaims.dropCall(notification.callId);
  }

  /** Declines a pushed call before its parked SIP INVITE reaches this device. */
  declinePushCall(callId: string): void {
    this.bridgeClaims.dropCall(callId);
    this.pushController?.declinePendingCall(callId);
  }

  private startPush(controller: PushWakeController): Promise<void> {
    // Share one deadline across register, connect and subsequent reconnects.
    return this.pushStartup ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.log.warn('Push registration timed out; continuing without waiting for the adapter.');
        this.releasePushStartup?.();
      }, 5000);
      this.releasePushStartup = () => {
        clearTimeout(timer);
        this.releasePushStartup = undefined;
        resolve();
      };
      void controller.start().then((registration) => {
        if (this.releasePushStartup) this.releasePushStartup();
        else if (registration) this.onPushRegistrationChange();
      });
    });
  }

  private onPushRegistrationChange(): void {
    if (this.destroyed) {
      return;
    }

    const ua = this.userAgent;
    if (!ua || !this.updateContact() || !this.wantRegistered) {
      return;
    }

    if (ua.isConnected()) {
      // Join or follow any REGISTER already in flight, just as a token update does.
      this.reregister();
    } else {
      this.reconnectNow();
    }
  }

  // A phone whose app is closed is woken through the contact it leaves.
  private leavesBinding(options?: { pageClosing?: boolean }): boolean {
    return options?.pageClosing === true && (this.pushController?.currentRegistration ?? null) !== null;
  }

  /** Settles the address of the current user agent once, for every caller that waits. */
  private settleContact(): Promise<void> {
    if (this.suspended) {
      // A cached page holds nothing. Its address is taken when it is shown.
      return Promise.resolve();
    }

    this.contactClaim ??= this.claimContact();
    return this.contactClaim;
  }

  // The tab's own address: the one it registered under before a reload, so
  // that the registrar keeps one binding for it and not one for each load.
  private async claimContact(): Promise<void> {
    const ua = this.userAgent!;
    const contact = this.contact!;
    const { uri } = ua.configuration;
    const { user = '', host } = contact.own;
    const releases = this.contactReleases;
    const tab = await claimTabContact(`${String(uri.user)}@${uri.host}`, { user, host });
    if (releases !== this.contactReleases) {
      // Let go meanwhile: destroyed, another identity, or a page that was cached.
      tab.release();
      return;
    }

    this.tabContact = tab;
    contact.rebase(tab.address, this.pushController?.currentRegistration ?? null, this.calls.size > 0);
  }

  /** Lets go of the tab's address: the user agent is given up, or the page is cached. */
  private releaseContact(): void {
    this.contactReleases += 1;
    this.tabContact?.release();
    this.tabContact = undefined;
    this.contactClaim = undefined;
  }

  /** Brings the contact in line with the push registration, as far as calls in progress let it. */
  private updateContact(): boolean {
    return this.contact?.update(this.pushController?.currentRegistration ?? null, this.calls.size > 0) === true;
  }

  // Has the registrar let go of contacts this device has replaced. It keeps a
  // push contact for weeks, and would ring and wake it for every call. One
  // that could not be removed is tried again with the next registration.
  // Resolves once each has been answered.
  private async removeBindings(ua: UserAgent, contact: PushContact, replaced: string[]): Promise<void> {
    const { uri } = ua.configuration;
    const registrar = this.sip?.UserAgent.makeURI(`sip:${uri.host}`);
    if (!registrar) {
      return;
    }

    const remove = (old: string) => new Promise<void>((resolve) => {
      this.log.debug('Removing a contact that was replaced');
      const extraHeaders = [`Contact: <${old}>;expires=0`, 'Expires: 0'];
      const request = ua.userAgentCore.makeOutgoingRequestMessage('REGISTER', registrar, uri, uri, {}, extraHeaders);
      ua.userAgentCore.register(request, {
        onAccept: () => {
          const inUse = contact.removed(old);
          if (inUse && this.wantRegistered && contact === this.contact) {
            this.reregister();
          }
          resolve();
        },
        onReject: () => resolve(),
      });
    });
    await Promise.all(replaced.map(remove));
  }

  /**
   * Changes the options of later calls without recreating the transport: the
   * codec order, the Opus bitrate asked for, and how long a call retries its
   * signalling. Calls in progress keep what they were made with.
   */
  updateOptions(options: TransportUpdateOptions): void {
    this.events.setMetadata(options);
    if (options.codecPreferences !== undefined) {
      this.codecModifier = createCodecModifier(options.codecPreferences, this.codecs);
    }
    if (options.maxAverageBitrate !== undefined) {
      this.maxAverageBitrate = options.maxAverageBitrate;
    }
    if (options.dscp !== undefined) {
      this.dscp = options.dscp;
    }
    if (options.maxCallSignalingTimeoutMs !== undefined) {
      this.maxCallSignalingTimeoutMs = durationOrZero(
        { maxCallSignalingTimeoutMs: options.maxCallSignalingTimeoutMs },
        'maxCallSignalingTimeoutMs',
        0,
      );
    }
    if (options.edge !== undefined) {
      this.edgeHint = options.edge;
    }
    if (options.reportEdgeHint !== undefined) {
      this.reportEdgeHint = options.reportEdgeHint;
    }
  }

  /**
   * Uses another token from now on. One that cannot be read is thrown back,
   * and the one there is goes on being used. One for another identity takes
   * effect once the calls in progress are over: they belong to the address
   * they were made from.
   */
  updateToken(token: string): void {
    if (this.destroyed || token === (this.waitingToken ?? this.token)) {
      return;
    }

    const current = this.currentCredentials;
    if (!this.userAgent || !current) {
      this.adoptEarlyToken(token);
      return;
    }

    const next = this.resolveCredentials(token, this.defaultDomain);
    this.retainBridgeClaims(token, next);
    // Invalidate old-principal feedback immediately, even when a call or a
    // REGISTER makes the signalling identity change wait.
    this.clearEventsForPrincipalChange(current, next, token);
    this.waitingToken = undefined;
    if (next.identity === current.identity && next.domain === current.domain) {
      const resume = this.registrationPolicy.paused;
      this.adoptToken(token, next);
      // Each subscription dialog is made again, so the platform challenges it with this token.
      this.subscriptions.tokenChanged();
      this.registerAgain(this.userAgent, resume);
    } else if (this.hasTiedCall() || this.registerPromise) {
      this.waitingToken = token;
    } else {
      this.changeIdentity(this.userAgent, current, token, next);
    }
  }

  // No user agent yet: adopt the token and clear the stale credentials so the
  // next user agent resolves the new identity, not the old one. The token
  // given first is read when it is used; one that replaces it and cannot be
  // read is thrown back.
  private adoptEarlyToken(token: string): void {
    if (this.token) {
      this.resolveCredentials(token, this.defaultDomain);
    }
    this.retainBridgeClaims(token);
    this.adoptToken(token);
  }

  /** A claim may be used only by the account and identity that received it. */
  private retainBridgeClaims(token: string, credentials?: SipCredentials): void {
    const identity = credentials?.identity ?? decodeToken(token)?.grants?.identity;
    this.bridgeClaims.retain(token, identity);
  }

  private clearEventsForPrincipalChange(current: SipCredentials, next: SipCredentials, token: string): void {
    // Custom resolvers may omit account. Use the raw JWT claims when possible;
    // if ownership is still unknowable, clearing is safer than sending an old
    // account's buffered event with a new token.
    const currentAccount = current.account ?? decodeToken(this.token)?.sub;
    const nextAccount = next.account ?? decodeToken(token)?.sub;
    if (next.identity !== current.identity || !currentAccount || !nextAccount || nextAccount !== currentAccount) {
      this.events.clear();
    }
  }

  // Requests are signed with the new token from the next challenge on,
  // without tearing down active dialogs.
  private adoptToken(token: string, credentials?: SipCredentials): void {
    this.registerGivenUp = false;
    this.registrationPolicy.reset();
    this.token = token;
    // With no credentials the last identity no longer applies: clearing them
    // makes the next user agent resolve the new token afresh.
    this.currentCredentials = credentials;
    clearRegistererAuthHeaders(this.registerer);
  }

  private registerAgain(ua: UserAgent, resume: boolean): void {
    if (!this.wantRegistered) {
      return;
    }

    if (ua.isConnected() && this.registered) {
      this.reregister();
    } else if (ua.isConnected()) {
      // Not from inside updateToken(): an application may call register()
      // after it, which this would be too late for.
      queueMicrotask(() => {
        if (!this.destroyed && this.wantRegistered && this.userAgent?.isConnected()) {
          this.reregister();
        }
      });
    } else if (resume) {
      // A synchronous error listener may still be inside attemptReconnect.
      queueMicrotask(() => this.reconnectNow());
    }
  }

  // A user agent has one address for life. Another identity is another user
  // agent: the old address is given up with the credentials it was registered
  // with, and the new one is registered if the old one was to be.
  private changeIdentity(ua: UserAgent, old: SipCredentials, token: string, next: SipCredentials): void {
    this.log.debug('Another identity: giving the old registration up');
    const { registerer, contact } = this;
    this.retired.set(ua, old);
    // The subscriptions were made as the old address: each ends, and the
    // new identity's are asked for by whoever watches.
    this.subscriptions.agentRetired(ua);
    this.userAgent = undefined;
    this.registerer = undefined;
    this.contact = undefined;
    this.releaseContact();
    this.edgeValue = undefined;
    this.homeValue = undefined;
    this.ownDomain.left(old.domain);
    this.socketGeneration += 1;
    this.startPromise = undefined;
    // Keep the queued dialog terminations (BYE/CANCEL/refusal) so the old
    // identity's dialogs are ended; they are owed by the agent being given
    // up. Drop the rest, which belong to the connection being replaced.
    const terminations = this.unsent.filter((entry) => entry.termination);
    this.unsent = this.unsent.filter((entry) => !entry.termination);
    if (terminations.length > 0) {
      this.retiringTerminations.set(ua, terminations.map(({ send, until }) => ({ send, until })));
    }
    this.liveness.stop();
    this.clearReconnectTimer();
    this.reconnectDelayMs = this.reconnectMinMs;
    this.adoptToken(token, next);
    this.events.clear();
    this.retireUserAgent(ua, registerer, contact);
    this.abandonUnregister();

    this.registrationEnded();
    // Reconnect the new identity, and the retired agents that still owe a
    // dialog termination. A pending connect, a call in progress, a queued
    // termination or the registration all need the socket.
    if (this.wantRegistered || this.connectionWaiters.length > 0 || this.calls.size > 0 || this.retiringTerminations.size > 0) {
      void this.ensureConnected()
        // A register() that waited for this sends its own.
        .then(() => (this.wantRegistered && this.patientRegisters === 0 ? this.restoreRegistration() : undefined))
        .catch((error: unknown) => this.onRegisterFailed(asVoiceMLError(error, ErrorCode.SignalingConnectionError)));
    }
  }

  // Gives a replaced user agent up: it stays reconnecting long enough to
  // flush its queued dialog terminations, then is unregistered and stopped.
  // With nothing left to flush it is retired within the approved lifetime.
  private retireUserAgent(ua: UserAgent, reg: Registerer | undefined, contact: PushContact | undefined): void {
    // With the socket up, or nothing left to flush, the old address is given
    // up at once. Only a disconnected agent that still owes a dialog
    // termination stays reconnecting for its window.
    if (ua.isConnected() || !this.retiringTerminations.has(ua)) {
      void this.shutDown(ua, reg, contact);
      return;
    }

    this.retiring.add(ua);
    const end = (): void => {
      clearTimeout(timer);
      this.retirements.delete(end);
      this.retiring.delete(ua);
      this.retiringTerminations.delete(ua);
      void this.shutDown(ua, reg, contact);
    };
    const timer = setTimeout(end, UNSENT_LIFETIME_MS);
    this.retirements.add(end);
  }

  private endRetirements(): void {
    for (const end of [...this.retirements]) {
      end();
    }
  }

  // Whether any call is tied to the present identity: those defer a change of
  // it, from the moment they ring. One that still waits for the connection
  // is placed as the new identity.
  private hasTiedCall(): boolean {
    return [...this.calls].some((call) => call.hasSession());
  }

  private useWaitingToken(): void {
    const token = this.waitingToken;
    if (token === undefined || this.hasTiedCall() || this.registerPromise) {
      return;
    }

    this.waitingToken = undefined;
    try {
      this.updateToken(token);
    } catch (error) {
      this.emit('error', asVoiceMLError(error, ErrorCode.AccessTokenInvalidVoice));
    }
  }

  // Registers with a new token. A REGISTER already under way may have been
  // signed with the old one, so this waits for it and then sends another;
  // tokens that arrive in the meantime are covered by that one.
  private reregister(): void {
    const current = this.registerPromise;
    if (!current) {
      this.registerWithNewToken();
      return;
    }

    if (this.reregisterQueued) {
      return;
    }

    this.reregisterQueued = true;
    void current
      .catch(() => undefined)
      .then(() => {
        // unregister() withdraws the request.
        if (!this.reregisterQueued) {
          return;
        }

        this.reregisterQueued = false;
        if (!this.destroyed && this.wantRegistered && this.userAgent?.isConnected()) {
          this.registerWithNewToken();
        }
      });
  }

  // The edge takes a subscription or a publication only from an address the
  // user is registered at. So where a registration is wanted, they wait for
  // its answer, on each connection anew.
  private async connectRegistered(): Promise<void> {
    do {
      await this.connectPatiently();
      if (this.awaitsRegistration()) {
        await new Promise<void>((resolve) => {
          this.registrationWaiters.push(resolve);
        });
      }
    } while (!this.userAgent?.isConnected());
  }

  private awaitsRegistration(): boolean {
    return this.canRegister() && !this.registered && !this.registerGivenUp;
  }

  /** The registration was answered, or is not wanted any more. */
  private releaseRegistrationWaiters(): void {
    if (!this.awaitsRegistration()) {
      for (const resolve of this.registrationWaiters.splice(0)) resolve();
    }
  }

  /** A REGISTER failed. With none to follow, the platform's answer to what waited is as good as this one. */
  private registrationFailed(): void {
    this.registerGivenUp = this.reconnectTimer === undefined && !this.reconnecting;
    this.releaseRegistrationWaiters();
  }

  // Registers without having been asked to, and says so when the device is
  // not registered: it goes through the same states as for register().
  private restoreRegistration(): Promise<void> {
    if (!this.registered && !this.restoring) {
      this.restoring = true;
      this.emit('registering');
    }

    return this.sendRegister();
  }

  /** The registration there was, or was to be again, is gone. */
  private registrationEnded(): void {
    if (this.registered || this.restoring) {
      this.registered = false;
      this.grantedExpires = undefined;
      this.restoring = false;
      this.emit('unregistered');
    }
  }

  private registerWithNewToken(): void {
    // A token the platform would not take is not tried again, and nothing is
    // said of it: updateToken() is what ends that.
    if (!this.canRegister()) {
      return;
    }
    void this.restoreRegistration().catch((error: unknown) => {
      this.onRegisterFailed(asVoiceMLError(error, ErrorCode.Authorization));
    });
  }

  // A WebSocket that cannot be opened raises an `error` and then a `close`,
  // and the SDK raises an error for each: 31000, and then 31005. A socket
  // the SDK gave up itself is another matter: the SDK says nothing of it.
  // Several callers can wait for one attempt: the first to hear of it says so.
  private emitFailure(error: VoiceMLError): void {
    if (this.silentFailures.has(error)) {
      return;
    }
    this.silentFailures.add(error);
    if (error === this.unopened) {
      this.emit('error', voiceMLError(
        ErrorCode.UnknownError,
        'An unknown error has occurred. See error details for more information.',
        error.originalError,
      ));
    }
    this.emit('error', error);
  }

  // A REGISTER nobody awaits has failed: reported once, and tried again
  // while there is a token worth trying.
  private onRegisterFailed(error: VoiceMLError): void {
    // What became of a token replaced since is no news of the one in use,
    // whose REGISTER follows. A page that is put away gave this one up. A
    // socket that dropped during the attempt has been reported already, and
    // what follows it is under way.
    if (this.destroyed || this.suspended || error === this.staleRefusal || error === this.dropped) {
      return;
    }

    this.registrationEnded();
    this.emitFailure(error);
    this.reportUnopened(error);
    this.scheduleReconnect();
    this.registrationFailed();
  }

  async register(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    const wasRetrying = this.reconnectTimer !== undefined;
    this.clearReconnectTimer();
    // Asked for by the application, it does not wait for a time the registrar named.
    this.registerNotBefore = 0;
    this.wantRegistered = true;

    // Until its REGISTER is answered, the reconnect sends none of its own.
    this.patientRegisters += 1;
    try {
      await this.connectPatiently();
      this.registerCalls += 1;
      try {
        await this.sendRegister();
      } finally {
        this.registerCalls -= 1;
      }
    } catch (error) {
      // This attempt took the place of an automatic retry that was due:
      // when it fails, put the retry back unless credentials are paused.
      if (wasRetrying) {
        this.scheduleReconnect();
      }
      this.registrationFailed();

      throw error;
    } finally {
      this.patientRegisters -= 1;
    }
  }

  async unregister(): Promise<void> {
    this.wantRegistered = false;
    this.releaseRegistrationWaiters();
    clearTimeout(this.keepTimer);
    this.bridgeClaims.discardPending();
    this.bridgeRegisterer = undefined;
    this.reregisterQueued = false;
    this.clearReconnectTimer();
    // A call may still need the socket.
    this.scheduleReconnect();

    // sip.js refuses a second REGISTER while one is unanswered.
    await this.registerPromise?.catch(() => undefined);
    const refresh = this.registerer && settled(this.registerer);
    if (refresh) {
      await this.untilAbandoned((resolve) => void refresh.then(resolve));
    }

    if (!this.registerer) {
      this.registrationEnded();
      return;
    }

    const reg = this.registerer;
    const { contact, userAgent } = this;
    clearRegistererAuthHeaders(reg);
    contact?.offer();
    await this.untilAbandoned((resolve, reject) => {
      const refused: NonNullable<Core.OutgoingRequestDelegate['onReject']> = (response) => {
        clearRegistererAuthHeaders(reg);
        this.keepRegistration(reg);
        reject(
          mapRegisterResponseError(
            response.message.statusCode ?? 500,
            response.message.reasonPhrase,
            response.message.getHeader('X-Twilio-Error'),
          ),
        );
      };
      void reg
        .unregister({
          requestDelegate: {
            onAccept: () => {
              clearRegistererAuthHeaders(reg);
              if (contact && userAgent) {
                void this.removeBindings(userAgent, contact, contact.unbind());
              }
              this.registered = false;
              this.grantedExpires = undefined;
              this.log.debug('Unregistered');
              this.emit('unregistered');
              resolve();
            },
            onReject: refused,
            // sip.js reports a final 3xx here rather than through onReject.
            onRedirect: refused,
          },
        })
        .catch((error: unknown) => {
          reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
        });
    });
  }

  // A wait of unregister(). The end of the user agent or of its socket settles
  // it too: the device is unregistered with either, and sip.js drops the
  // request without a word.
  private untilAbandoned(wait: (resolve: () => void, reject: (error: VoiceMLError) => void) => void): Promise<void> {
    let end: () => void;
    return new Promise<void>((resolve, reject) => {
      end = resolve;
      this.unregistering.add(end);
      wait(resolve, reject);
    }).finally(() => this.unregistering.delete(end));
  }

  private abandonUnregister(): void {
    for (const end of this.unregistering) {
      end();
    }
  }

  // A refused unregister() leaves the device registered, and has to keep it
  // so: sip.js refreshes no more after it. The registration is refreshed at
  // half of the time it has left — the time the registrar granted, not the
  // time the REGISTER asked for — and restored like any other when it is lost.
  private keepRegistration(reg: Registerer): void {
    if (this.destroyed || !this.registered || reg !== this.registerer) {
      return;
    }

    this.wantRegistered = true;
    const left = this.registeredAt + (this.grantedExpires ?? this.registerExpires) * 1_000 - Date.now();
    this.keepTimer = setTimeout(() => {
      if (this.wantRegistered && this.registered && this.userAgent?.isConnected()) {
        this.reregister();
      }
    }, Math.max(KEEP_REGISTRATION_MIN_MS, left / 2));
  }

  async connect(params: Record<string, string>, options?: AcceptOptions): Promise<SipTransportCall> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    const call = SipTransportCall.createOutgoing(params, this.mediaConfig(), options);
    this.trackCall(call);

    // A manual reconnect's connectToken: the Device has already validated it
    // synchronously; the INVITE carries the redeem string the platform's
    // redemption reads.
    const reconnect = connectTokenOf(options);
    if (reconnect) {
      call.setReconnect(reconnect);
    }

    try {
      await this.placeOutgoingCall(call, params);
      if (this.destroyed) {
        throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
      }
      return call;
    } catch (error) {
      const failure = asVoiceMLError(error);
      if (isMicrophoneError(failure)) {
        // The 2.19.2 reference resolves connect() with the Call whose
        // microphone was refused: the call ends — disconnect, then the
        // error — once the Device has exposed it. The next turn, so the
        // Device's own continuation attaches the public Call first.
        setTimeout(() => call.failInitialInput(failure), 0);
        return call;
      }
      // The Device has no Call to report yet. End the transport call silently
      // and give the promise the same failure instead of scheduling events. A
      // raw error the call did not map itself keeps the signalling failure
      // connect() has always rejected with.
      this.calls.delete(call);
      call.release();
      queueMicrotask(() => {
        this.useWaitingToken();
        this.onPushRegistrationChange();
      });
      throw asVoiceMLError(error, ErrorCode.SignalingConnectionError);
    }
  }

  private edgeHintHeaders(): string[] {
    const hint = this.reportEdgeHint ? sanitizedEdgeHint(this.edgeHint) : undefined;
    return hint ? [`${EDGE_HINT_HEADER}: ${hint}`] : [];
  }

  private captureRoute(message: { getHeader(name: string): string | undefined }): void {
    this.edgeValue = routeNamed(message.getHeader(EDGE_HEADER)) ?? this.edgeValue;
    this.homeValue = routeNamed(message.getHeader(HOME_HEADER)) ?? this.homeValue;
  }

  private mediaConfig(): SipCallMediaConfig {
    let generation = this.events.currentGeneration;
    const metadata = this.events.metadataSnapshot();
    return {
      codecModifier: this.codecModifier,
      runtime: this.mediaRuntime,
      sdhOptions: () => this.sdhOptions(),
      pendingSelection: () => this.inputChange,
      outputDeviceIds: () => this.outputDeviceIds,
      dtmfPauseMs: this.dtmfPauseMs,
      beginDiscovery: () => {
        generation = this.events.currentGeneration;
      },
      discoverEvents: (url) => {
        if (generation === this.events.currentGeneration) this.events.setEndpoint(url);
      },
      discoverRoute: (message) => this.captureRoute(message),
      postFeedback: (score, issue, direction, call) => this.events.postFeedback(score, issue, direction, call, metadata),
      dscp: () => this.dscp,
      processRemote: (stream) => this.remoteStreamProcessor?.(stream) ?? Promise.resolve(stream),
      postMetrics: (samples, direction, call) => this.events.postMetrics(samples, direction, call, metadata),
      postQualityEvent: (level, group, name, payload, direction, call) =>
        this.events.postQualityEvent(level, group, name, payload, direction, call, metadata),
    };
  }

  /**
   * Plays each call's remote audio through the helper's remote processor
   * now in force, or back to the raw stream when none is: the helper calls
   * it when a remote processor is added or removed.
   */
  async rerouteRemote(): Promise<void> {
    await Promise.allSettled([...this.calls].map((call) => call.rerouteRemoteAudio()));
  }

  private whenConnected(send: () => void, termination?: boolean): boolean {
    if (this.userAgent?.isConnected()) {
      send();
      return true;
    }

    if (!this.destroyed) {
      this.unsent.push({ send, until: Date.now() + UNSENT_LIFETIME_MS, termination: termination === true });
      this.scheduleReconnect();
    }
    return false;
  }

  private sendUnsent(): void {
    const now = Date.now();
    for (const { send, until } of this.unsent.splice(0)) {
      if (until > now) {
        send();
      }
    }
  }

  private sdhOptions(): SessionDescriptionHandlerOptions {
    const audio = Object.keys(this.inputConstraints).length > 0 ? { ...this.inputConstraints } : true;
    return { constraints: { audio, video: false } } as SessionDescriptionHandlerOptions;
  }

  /**
   * Captures with these constraints from now on. Every call in progress
   * opens the microphone before any changes over, and those that changed go
   * back when another cannot: it is all of them or none.
   */
  useInput(constraints: MediaTrackConstraints): Promise<void> {
    return this.inInputTurn(() => this.changeInput(constraints));
  }

  // Input changes are made one after another, in the order they were asked
  // for, so the last asked for is the one that stays, and each one's rollback
  // goes back to what the one before it left. Initial acquisition waits for
  // the outcome but handles a failed selection by using the choice that
  // stayed in place.
  private inInputTurn(change: () => Promise<void>): Promise<void> {
    const turn = this.inputChange.then(change);
    this.inputChange = turn.catch(() => undefined);
    return turn;
  }

  private async changeInput(constraints: MediaTrackConstraints): Promise<void> {
    const calls = [...this.calls];
    const opened = await Promise.allSettled(calls.map((call) => call.openInput(constraints)));
    const failed = opened.find((each) => each.status === 'rejected');
    if (failed) {
      opened.forEach((each) => each.status === 'fulfilled' && each.value.discard());
      throw asVoiceMLError(failed.reason, ErrorCode.MediaConnectionFailed);
    }

    const changed = await Promise.allSettled(opened.map((each) => (each.status === 'fulfilled' ? each.value.use() : undefined)));
    const stuck = changed.find((each) => each.status === 'rejected');
    if (stuck) {
      await Promise.all(calls.filter((_, i) => changed[i].status === 'fulfilled').map((call) => this.restoreInput(call)));
      throw asVoiceMLError(stuck.reason, ErrorCode.MediaConnectionFailed);
    }

    this.selectedInput = undefined;
    this.inputConstraints = constraints;
  }

  /**
   * Captures from this held stream from now on: every call in progress takes
   * a clone of it before any changes over, and those that changed go back
   * when another cannot. The stream belongs to the caller: what a call stops
   * as it ends is its own clone. Later calls are given clones too. The
   * acquisition is a promise: a call that starts while it runs waits for the
   * selection instead of opening a microphone of its own.
   */
  useInputStream(acquisition: Promise<MediaStream>, constraints?: MediaTrackConstraints): Promise<void> {
    // It may fail while an earlier change is still being made: that is this
    // change's failure, read in its turn, and no unhandled rejection before.
    acquisition.catch(() => undefined);
    return this.inInputTurn(() => this.changeInputStream(acquisition, constraints));
  }

  private async changeInputStream(acquisition: Promise<MediaStream>, constraints?: MediaTrackConstraints): Promise<void> {
    const calls = [...this.calls];
    const previous = this.selectedInput;
    const stream = await acquisition;
    const opened = await Promise.allSettled(calls.map((call) => call.openHeldInput(stream)));
    const failed = opened.find((each) => each.status === 'rejected');
    if (failed) {
      opened.forEach((each) => each.status === 'fulfilled' && each.value.discard());
      throw asVoiceMLError(failed.reason, ErrorCode.MediaConnectionFailed);
    }

    const changed = await Promise.allSettled(opened.map((each) => (each.status === 'fulfilled' ? each.value.use() : undefined)));
    const stuck = changed.find((each) => each.status === 'rejected');
    if (stuck) {
      await Promise.all(
        calls
          .filter((_, i) => changed[i].status === 'fulfilled')
          .map((call) => (previous ? this.restoreHeldInput(call, previous) : this.restoreInput(call))),
      );
      throw asVoiceMLError(stuck.reason, ErrorCode.MediaConnectionFailed);
    }

    this.selectedInput = stream;
    // A stream that is no microphone (a fileInputStream) comes with no
    // constraints: the application's stay, for a microphone opened again.
    if (constraints !== undefined) {
      this.inputConstraints = constraints;
    }
  }

  /** Forgets the held stream: later calls capture afresh. Calls in progress keep their clones. */
  clearInput(constraints: MediaTrackConstraints): Promise<void> {
    return this.inInputTurn(async () => {
      this.selectedInput = undefined;
      this.inputConstraints = constraints;
    });
  }

  // The microphone the call had is closed by now, so it is opened again.
  private async restoreInput(call: SipTransportCall): Promise<void> {
    try {
      const previous = await call.openInput(this.inputConstraints);
      await previous.use();
    } catch (error) {
      this.log.warn(`A call could not go back to its microphone: ${asVoiceMLError(error).message}`);
    }
  }

  // The clone the call had is closed by now, so it takes one of the stream
  // it had before.
  private async restoreHeldInput(call: SipTransportCall, stream: MediaStream): Promise<void> {
    try {
      const previous = await call.openHeldInput(stream);
      await previous.use();
    } catch (error) {
      this.log.warn(`A call could not go back to its microphone: ${asVoiceMLError(error).message}`);
    }
  }

  /**
   * Plays calls on this device from now on: all of those in progress or
   * none, and later ones. An empty string is the default one.
   */
  useOutput(deviceId: string): Promise<void> {
    return this.useOutputs(deviceId === '' ? [] : [deviceId]);
  }

  /**
   * Plays calls on these devices from now on, all of them at once: all of
   * those in progress or none, and later ones. An empty list is the
   * browser's default.
   */
  async useOutputs(deviceIds: readonly string[]): Promise<void> {
    const calls = [...this.calls];
    const previous = this.outputDeviceIds;
    // Publish the new choice before the calls move, so a call wired while the
    // change is in flight reads it rather than the value it is replacing; a
    // failed change puts the previous one back.
    this.outputDeviceIds = [...deviceIds];
    const changed = await Promise.allSettled(calls.map((call) => call.useOutputs(deviceIds)));
    const stuck = changed.find((each) => each.status === 'rejected');
    if (stuck) {
      this.outputDeviceIds = previous;
      // Roll back every live call, not just those the change started with: a
      // call wired while the change was in flight reads the published choice
      // and starts on the refused selection. A call that ended meanwhile is
      // no longer tracked, and for a call already back on the previous
      // selection the rollback is idempotent.
      await Promise.allSettled([...this.calls].map((call) => call.useOutputs(previous)));
      throw new PlaybackError('Could not select the audio output.', stuck.reason);
    }
  }

  private trackCall(call: SipTransportCall): void {
    this.calls.add(call);
    call.onTerminated = () => {
      this.calls.delete(call);
      // Not from inside the change of state sip.js is making.
      queueMicrotask(() => {
        this.useWaitingToken();
        this.onPushRegistrationChange();
      });
    };
    call.whenConnected = (send, termination) => this.whenConnected(send, termination);
    call.onUnanswered = () => this.liveness.check();
  }

  private callsLoseSignalling(): void {
    for (const call of [...this.calls]) {
      call.signallingLost();
    }
  }

  // A call is told of each attempt to open the socket
  // again that fails, after the device's error.
  private reportUnopened(error: VoiceMLError): void {
    if (error === this.unopened) {
      this.unopened = undefined;
      this.callsLoseSignalling();
    }
  }

  /**
   * Closes the connection for a page that goes into the back/forward cache.
   * The contact stays at the registrar, which would have to challenge the
   * request that removes it and cannot reach the page any more. The next
   * registration has the same one.
   */
  suspend(): void {
    if (this.destroyed) {
      return;
    }

    this.log.debug('The page may be cached: closing the connection');
    this.suspended = true;
    // Nothing can be unsubscribed on a socket that is closing: the dialogs
    // are dropped here and made again when the page is shown.
    this.subscriptions.socketLost();
    // A held lock can keep a page out of the cache. The address is taken
    // again when the page is shown: it is in the tab's storage still.
    this.releaseContact();
    // The close that follows ends any open in flight: it is the page's own
    // act, not a fault, and must not clear a newer open's promise.
    this.socketGeneration += 1;
    this.restoring = false;
    this.abandonWaiters(voiceMLError(ErrorCode.SignalingConnectionClosed, 'The page is in the back/forward cache.'));
    this.reregisterQueued = false;
    this.clearReconnectTimer();
    // sip.js calls onDisconnect before resolving this promise. Waiting for it
    // after resume keeps that intentional close from ending the new attempt.
    // A socket still opening has no Connected -> Disconnected callback; its
    // generation guard already owns it, and its close must not block resume.
    const wasOpening = this.startPromise !== undefined;
    const closing = this.userAgent?.transport.disconnect().catch(() => undefined);
    this.closeBeforeResume = wasOpening ? undefined : closing;
  }

  resume(): boolean {
    this.suspended = false;
    // Reset the backoff before the retry reads it, so the wake itself is
    // prompt; register() takes the place of this retry, and puts it back if
    // it fails.
    this.reconnectDelayMs = this.reconnectMinMs;
    this.scheduleReconnect();

    return this.canRegister();
  }

  destroy(options?: { pageClosing?: boolean }): void {
    if (this.destroyed) {
      return;
    }

    const leaveBinding = this.leavesBinding(options);
    this.destroyed = true;
    this.releasePushStartup?.();
    this.pushController?.destroy();
    this.bridgeClaims.clear();
    this.bridgeRegisterer = undefined;
    for (const call of this.calls) {
      call.release();
    }
    this.calls.clear();
    this.unsent = [];
    this.subscriptions.closing();
    this.endRetirements();
    this.waitingToken = undefined;
    this.wantRegistered = false;
    this.releaseRegistrationWaiters();
    clearTimeout(this.keepTimer);
    this.registered = false;
    this.liveness.stop();
    this.clearReconnectTimer();
    this.detachBrowserListeners();
    this.abandonRegister?.(voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.'));
    const closeError = voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    this.cancelCloseWaits(closeError);
    this.abandonWaiters(closeError);
    this.abandonUnregister();

    const reg = this.registerer;
    this.registerer = undefined;
    const { userAgent: ua, contact } = this;
    this.userAgent = undefined;
    this.contact = undefined;
    this.releaseContact();
    this.socketGeneration += 1;
    this.startPromise = undefined;
    if (ua && leaveBinding) {
      if (reg) {
        abandonRegistration(reg);
      }
      // The page is going away: nothing more is sent on its socket.
      this.subscriptions.forget(ua);
      void ua.stop().catch(() => undefined);
    } else if (ua) {
      void this.shutDown(ua, reg, contact);
    }

    this.events.destroy();
    this.removeAllListeners();
  }

  // Gives the registration up, with the contacts that were replaced and are
  // at the registrar still, and closes the socket once the registrar has
  // answered, or at the deadline when it does not. The un-REGISTER needs a
  // challenge answered, so the socket cannot close behind the request.
  // destroy() does not wait for this: the transport is over for its caller.
  private async shutDown(ua: UserAgent, reg: Registerer | undefined, contact: PushContact | undefined): Promise<void> {
    const replaced = this.replacedBindings(contact);
    if (ua.isConnected() && (reg || replaced.length > 0 || this.subscriptions.pendingRelease(ua))) {
      const released = this.subscriptions.release(ua);
      const first = this.subscriptions.beforeUnregister(ua, released);
      const unregister = async (registerer: Registerer): Promise<void> => {
        if (first) {
          await first;
        }
        await releaseRegistration(registerer);
      };
      await this.withinDeadline([
        reg && unregister(reg).catch(() => undefined),
        contact && this.removeBindings(ua, contact, replaced),
        released,
      ]);
    }

    this.subscriptions.forget(ua);
    // One that could not be given up has its refresh timer running still.
    void reg?.dispose().catch(() => undefined);
    await ua.stop().catch(() => undefined);
  }

  /** Puts the contact up for the removal, and names the bindings it replaces. */
  private replacedBindings(contact: PushContact | undefined): string[] {
    contact?.offer();
    return contact?.unbind() ?? [];
  }

  /** Waits for each of the given, or for the deadline when one keeps silent. */
  private async withinDeadline(waits: Array<Promise<unknown> | false | undefined>): Promise<void> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(waits),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, UNREGISTER_DEADLINE_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }

  /**
   * Exposed for tests and observability: triggers an immediate reconnect check,
   * whatever `Retry-After` the registrar last gave.
   */
  reconnectNow(): void {
    this.registerNotBefore = 0;
    this.retryNow();
  }

  // Ends the backoff. A wait the registrar asked for stays in force: the
  // socket is opened if need be, and the REGISTER follows when that is over.
  private retryNow(): void {
    if (!this.needsSocket() || this.registerPromise) {
      return;
    }

    this.clearReconnectTimer();
    this.reconnectDelayMs = this.reconnectMinMs;
    void this.attemptReconnect();
  }

  private async placeOutgoingCall(call: SipTransportCall, params: Record<string, string>): Promise<void> {
    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    await this.connectPatiently();

    if (this.destroyed || !this.userAgent || !this.currentCredentials || !this.sip) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport is no longer available.');
    }

    const { target, direct } = targetOf(call, params);
    const targetUri = makeTargetUri(this.sip, target, this.currentCredentials.domain);
    if (!targetUri) {
      throw voiceMLError(ErrorCode.MalformedRequest, `Invalid call target: ${target}`);
    }

    const extraHeaders = [...encodeParamHeaders(params), ...this.edgeHintHeaders(), ...callHeaders(call, direct)];
    const displayName = direct ? directCallingName(params.CallingName) : undefined;
    const inviter = new this.sip.Inviter(this.userAgent, targetUri, {
      extraHeaders,
      ...(displayName ? { params: { fromDisplayName: displayName } } : {}),
      sessionDescriptionHandlerModifiers: [this.codecModifier],
      sessionDescriptionHandlerOptions: call.captureOptions(),
      // Plays what comes with a 183: the ringback, or an announcement.
      // sip.js needs an INVITE that does not fork, and the edge sends this
      // one to a single server; a direct call rings every device of the client.
      earlyMedia: !direct,
    });

    logCall(this.log, call, inviter, 'outgoing');
    await call.startOutgoing(inviter);
  }

  private cancelCloseWaits(error: VoiceMLError): void {
    for (const fail of [...this.closeWaiters]) fail(error);
  }

  /**
   * Waits for the cached page's intentional close, up to a moment: `true`
   * when it finished, `false` when the wait ran out first. Only destroy()
   * rejects this, through cancelCloseWaits.
   */
  private waitForSuspendedClose(closing: Promise<void>): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.closeWaiters.delete(fail);
      };
      const fail = (error: VoiceMLError): void => {
        cleanup();
        reject(error);
      };
      this.closeWaiters.add(fail);
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, SUSPEND_CLOSE_TIMEOUT_MS);
      void closing.then(() => {
        cleanup();
        resolve(true);
      });
    });
  }

  // A cached page can be shown before its intentional close has finished. A
  // rapid second hide can replace that close while we await the first. A
  // close that lags must not starve the restoration: a network path that
  // died while the page was cached reports its close only when the
  // browser's own TCP timeout lands, minutes on. When the wait runs out,
  // go on without it — sip.js connects from Disconnecting, which aborts the
  // old close, and it ignores the old socket's late events. Failing the
  // wait instead would fail every retry on the same unresolved promise, and
  // the replacement could never be opened.
  private async settleSuspendedClose(): Promise<void> {
    while (this.closeBeforeResume) {
      const closing = this.closeBeforeResume;
      const closed = await this.waitForSuspendedClose(closing);
      if (this.closeBeforeResume !== closing) {
        continue;
      }
      this.closeBeforeResume = undefined;
      if (!closed) {
        // The late event is ignored, and what waited for it ends here.
        this.endCachedConnection();
        this.log.warn('The cached page\'s old connection did not close in time; replacing it');
        return;
      }
    }
  }

  // A user agent is made with an address of sip.js's making. Before anything
  // is sent, the tab takes the address it had before a reload. Another
  // identity may replace the user agent meanwhile: then that one is settled.
  private async readyUserAgent(sip: SipModule): Promise<void> {
    for (;;) {
      if (!this.userAgent) {
        this.createUserAgent(sip);
      }
      const settling = this.userAgent;
      await this.settleContact();
      if (this.destroyed) {
        throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
      }
      if (this.userAgent === settling) {
        return;
      }
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    await this.settleSuspendedClose();
    const sip = this.sip ?? (await loadSipModule());
    this.sip = sip;

    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    // Include the initial registration in the first Contact if the adapter
    // answers in time. A late result updates an existing registration.
    if (this.pushController) await this.startPush(this.pushController);
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    await this.readyUserAgent(sip);

    if (this.suspended) {
      throw voiceMLError(ErrorCode.SignalingConnectionClosed, 'The page is in the back/forward cache.');
    }

    const ua = this.userAgent!;
    if (!ua.isConnected()) {
      await this.openSocket(sip, ua);
    }

    await this.reconnectRetiring();
  }

  // Reopens the socket of every user agent given up for another identity, so
  // the dialog terminations queued for them go out before they retire.
  private async reconnectRetiring(): Promise<void> {
    for (const retired of [...this.retiring]) {
      if (this.destroyed || retired.isConnected()) {
        continue;
      }

      await retired.reconnect().catch(() => undefined);
      if (!retired.isConnected()) {
        continue;
      }

      // Flush this agent's terminations now that its socket is up. An
      // expired one is dropped, as an ordinary unsent send would be.
      const now = Date.now();
      for (const { send, until } of this.retiringTerminations.get(retired)?.splice(0) ?? []) {
        if (until > now) {
          send();
        }
      }
    }
  }

  // Connects, and waits for a connection that cannot be opened yet, as the
  // register() and connect() methods wait. Each attempt the network
  // fails raises its error, each one the SDK gives up itself raises none, and
  // the next follows the backoff. What the platform refuses, and what ends
  // the transport, are thrown.
  private async connectPatiently(): Promise<void> {
    try {
      await this.ensureConnected();
      return;
    } catch (error) {
      const failure = asVoiceMLError(error, ErrorCode.SignalingConnectionClosed);
      if (this.destroyed || this.suspended || failure.code !== ErrorCode.SignalingConnectionClosed) {
        throw failure;
      }
      this.emitFailure(failure);
      this.reportUnopened(failure);
      // A listener may have ended the transport on that error. Nothing will
      // open a socket for a waiter now: that destroy() has already been past
      // abandonWaiters(), and it schedules no reconnect. The waiter is told
      // what destroy() tells one, so that register() settles as it does then.
      if (this.destroyed) {
        throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
      }
    }

    await new Promise<void>((resolve, reject) => {
      this.connectionWaiters.push({ resolve, reject });
      this.scheduleReconnect();
    });
  }

  /** Lets down whoever waits for a connection, which will not come. */
  private abandonWaiters(error: VoiceMLError): void {
    for (const waiter of this.connectionWaiters.splice(0)) waiter.reject(error);
  }

  private async openSocket(sip: SipModule, ua: UserAgent): Promise<void> {
    // A suspension or an identity change can replace an open that is in
    // flight. Loop until the open we awaited is still the current one, so an
    // obsolete open neither fails this call nor hides a newer one. While the
    // page is cached no socket is to be opened at all.
    while (!this.destroyed) {
      if (this.suspended) {
        throw voiceMLError(ErrorCode.SignalingConnectionClosed, 'The page is in the back/forward cache.');
      }
      if (!this.startPromise || this.startGeneration !== this.socketGeneration) {
        if (!this.installOpen(sip, ua)) {
          return;
        }
      }

      const generation = this.startGeneration;
      await this.startPromise;
      if (generation === this.socketGeneration) {
        break;
      }
    }

    if (!ua.isConnected()) {
      return;
    }

    this.lostAt = undefined;
    for (const waiter of this.connectionWaiters.splice(0)) waiter.resolve();
    this.liveness.start();
    this.sendUnsent();
    for (const call of [...this.calls]) {
      call.signallingReopened();
    }
    // The dialogs made on the old socket died with it. Where a registration is
    // wanted it is asked for again on this one, and they wait for the answer.
    this.registerGivenUp = false;
    this.subscriptions.socketRestored();
  }

  /**
   * Opens this agent's socket as the current open, and says whether it did:
   * false when the agent was retired while an earlier open was in flight
   * and no replacement was installed. An identity change that needs a
   * socket opens one itself; restarting the retired agent here would leak
   * a socket no bookkeeping reaches any more — destroy() stops only the
   * current agent's.
   */
  private installOpen(sip: SipModule, ua: UserAgent): boolean {
    if (ua !== this.userAgent) {
      return false;
    }

    // start() connects only a user agent that is not started yet. On one
    // whose socket dropped, or whose first connection failed, it returns
    // without connecting, and reconnect() is what opens the socket.
    const generation = this.socketGeneration;
    this.startGeneration = generation;
    // When this attempt began: a socket that fails at the connection timeout
    // was closed by the SDK, and one that fails before it by the network.
    const began = Date.now();
    const opening = ua.state === sip.UserAgentState.Started ? ua.reconnect() : ua.start();
    this.log.debug(`Connecting to ${this.server}`);
    this.startPromise = opening
      .then(() => {
        this.log.debug('Connected');
        if (generation === this.socketGeneration && ua === this.userAgent && !this.suspended) {
          this.emit('connected');
        }
      })
      .catch((error: unknown) => {
        if (generation === this.socketGeneration) {
          this.unopened = this.lostSocket(error);
          if (Date.now() - began >= this.connectTimeoutMs()) {
            this.silentFailures.add(this.unopened);
          }
          throw this.unopened;
        }
        // An open a suspension or an identity change closed: no fault to
        // report, and nothing of a newer open's to clear.
      })
      .finally(() => {
        if (generation === this.socketGeneration) {
          this.startPromise = undefined;
        }
      });

    return true;
  }

  // How long sip.js waits for a socket to open before it closes it itself:
  // its connectionTimeout, 5 seconds unless the application set another
  // through the transport's options. What follows that close looks exactly
  // like what the network does to a socket, so it is told apart by the clock.
  private connectTimeoutMs(): number {
    const seconds = (this.extraTransportOptions ?? {}).connectionTimeout;
    return (typeof seconds === 'number' && seconds > 0 ? seconds : 5) * 1000;
  }

  // The edge answers an OPTIONS before it looks at who sent it. Any answer
  // will do: it is the connection that is asked after.
  private askPlatform(): void {
    const { userAgent: ua, sip } = this;
    const { uri } = ua?.configuration ?? {};
    const target = uri && sip?.UserAgent.makeURI(`sip:${uri.host}`);
    if (!ua || !uri || !target) {
      return;
    }

    const request = ua.userAgentCore.makeOutgoingRequestMessage('OPTIONS', target, uri, target, {});
    ua.userAgentCore.request(request);
  }

  // Closes a socket the platform does not answer on. The browser may take
  // its time over that, or never report the close at all (a NAT forgot the
  // connection), so the reconnect is scheduled here rather than left to the
  // close event. The fault is kept for the disconnect to report, and cleared
  // when it is consumed.
  private giveUpSocket(): void {
    this.log.warn('The platform does not answer: opening another connection');
    this.socketFault = new Error('The platform does not answer on the connection.');
    void this.userAgent?.transport.disconnect().catch(() => undefined);
    this.scheduleReconnect();
  }

  private acquireInitialMedia(
    session: Session,
    constraints: MediaStreamConstraints,
    handler: SessionDescriptionHandler,
  ): Promise<MediaStream> {
    const call = [...this.calls].find((each) => each.ownsSession(session));
    if (!call) {
      return Promise.reject(new Error('The call that owns this media session is gone.'));
    }
    if (!this.selectedInput) {
      try {
        this.localInputOpener?.();
      } catch (error) {
        this.log.warn(`The microphone could not be opened through the audio processor: ${asVoiceMLError(error).message}`);
      }
    }
    return call.acquireInitialMedia(constraints, handler, () => this.selectedInput);
  }

  // Makes the media handler of a call, with what the application gave for this
  // one over what every call has. A configuration the browser refuses is
  // reported the documented way.
  private makeHandler(
    factory: SessionDescriptionHandlerFactory,
    session: Session,
    options: Parameters<SessionDescriptionHandlerFactory>[1],
  ): SessionDescriptionHandler {
    const wanted = [...this.calls].find((each) => each.ownsSession(session))?.rtcConfiguration;
    if (!wanted) {
      return factory(session, options);
    }

    const usual = (options as { peerConnectionConfiguration?: RTCConfiguration } | undefined)?.peerConnectionConfiguration;
    const own = { ...options, peerConnectionConfiguration: { ...usual, ...wanted } };
    try {
      return factory(session, own);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw voiceMLError(ErrorCode.UnknownError, `Unable to set up the RTCPeerConnection: ${reason}`, error);
    }
  }

  private createBrowserHandler(
    sip: SipModule,
    session: Session,
    options: Parameters<SessionDescriptionHandlerFactory>[1],
  ): SessionDescriptionHandler {
    const mediaFactory = (constraints: MediaStreamConstraints, handler: SessionDescriptionHandler) =>
      this.acquireInitialMedia(session, constraints, handler);
    if (!this.mediaRuntime.customConstructors) {
      const browserHandler = sip.Web.defaultSessionDescriptionHandlerFactory(mediaFactory);
      return supportIceRestart(browserHandler(session, options));
    }

    const given = options as {
      iceGatheringTimeout?: number;
      peerConnectionConfiguration?: RTCConfiguration;
    } | undefined;
    const logger = session.userAgent.getLogger('sip.SessionDescriptionHandler');
    return supportIceRestart(new RuntimeSessionDescriptionHandler(
      logger,
      mediaFactory,
      {
        iceGatheringTimeout: given?.iceGatheringTimeout ?? 5000,
        peerConnectionConfiguration: {
          ...sip.Web.defaultPeerConnectionConfiguration(),
          ...given?.peerConnectionConfiguration,
        },
      },
      this.mediaRuntime,
    ));
  }

  private createUserAgent(sip: SipModule): void {
    const creds = this.currentCredentials ?? this.resolveCredentials(this.token, this.defaultDomain);
    this.currentCredentials = creds;

    const uri = sip.UserAgent.makeURI(`sip:${creds.identity}@${creds.domain}`);
    if (!uri) {
      throw voiceMLError(ErrorCode.InvalidClientName, `Invalid SIP identity: ${creds.identity}`);
    }

    const uaOptions: UserAgentOptions = {
      uri,
      authorizationUsername: creds.identity,
      authorizationPassword: creds.token,
      userAgentString: this.userAgentString,
      contactParams: {
        transport: 'ws',
        ...buildPushContactParams(this.pushController?.currentRegistration),
      },
      gracefulShutdown: false,
      noAnswerTimeout: NO_ANSWER_TIMEOUT_S,
      logBuiltinEnabled: false,
      logConfiguration: false,
      // sip.js's own log, for a fault this one does not explain: what it
      // warns of at debug, the rest and every message at trace. What it
      // calls an error is reported by this transport when it is one.
      logConnector: (level, category, label, content) => {
        const line = `${category}${label ? ` ${label}` : ''}: ${String(content)}`;
        if (level === 'error' || level === 'warn') {
          this.sipLog.debug(line);
        } else {
          this.sipLog.trace(line);
        }
      },
      transportOptions: {
        traceSip: true,
        ...(this.extraTransportOptions ?? {}),
        server: this.server,
      },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: {
          iceServers: this.iceServers,
        },
        iceGatheringTimeout: this.iceGatheringTimeoutMs,
      },
      delegate: {
        onDisconnect: (error?: Error) => {
          if (ua === this.userAgent) {
            this.onTransportDisconnect(error ?? this.socketFault, error !== undefined && brokeOff(error));
          }
        },
        onInvite: (invitation: Invitation) => {
          this.onIncomingInvite(ua, invitation);
        },
        onMessage: (message) => {
          void this.onText(ua, message).catch((error: unknown) => {
            this.log.debug(`A text message could not be answered: ${asVoiceMLError(error).message}`);
          });
        },
      },
    };

    if (this.transportConstructor) {
      uaOptions.transportConstructor = this.transportConstructor;
    }

    const makeHandler: SessionDescriptionHandlerFactory =
      this.sessionDescriptionHandlerFactory ??
      ((session, options) => this.createBrowserHandler(sip, session, options));
    uaOptions.sessionDescriptionHandlerFactory = (session, options) =>
      limitAverageBitrate(this.makeHandler(makeHandler, session, options), this.maxAverageBitrate);

    const ua = new sip.UserAgent(uaOptions);
    const { transport } = ua;
    const receive = transport.onMessage;
    transport.onMessage = (message) => {
      if (ua === this.userAgent) {
        this.liveness.heard();
      }
      receive?.call(transport, message);
    };
    installTokenAuthentication(
      ua,
      () => this.retired.get(ua) ?? this.requireCredentials(),
      (request) => this.attachBridgeClaim(ua, request),
    );

    this.userAgent = ua;
    this.contact = new PushContact(ua.contact.uri, `${creds.identity}@${creds.domain}`);
    this.updateContact();
    this.attachBrowserListeners();
  }

  // A text message for the address, outside any call. sip.js answers 200 to
  // one that nobody handles, and the platform then lets go of it; a refusal
  // leaves it stored there for a device that takes it.
  private async onText(ua: UserAgent, message: Message): Promise<void> {
    const { request } = message;
    const { from } = request;
    let statusCode = 480;
    try {
      if (ua === this.userAgent && this.texting.receiver) {
        statusCode = await this.texting.receiver({
          from: `sip:${from.uri.user ?? ''}@${from.uri.host}`,
          contentType: request.getHeader('Content-Type'),
          body: request.body,
          requestId: `${request.cseq}:${request.callId}`,
        });
      }
    } finally {
      await (statusCode < 300 ? message.accept({ statusCode }) : message.reject({ statusCode }));
    }
  }

  private createTexting(): TransportTexting {
    const address = (): string | undefined => this.textAddress();
    const ready = (): boolean => this.registered;
    return {
      receiver: undefined,
      get address() {
        return address();
      },
      get ready() {
        return ready();
      },
      send: (to, body, contentType) => this.sendText(to, body, contentType),
    };
  }

  private textAddress(): string | undefined {
    try {
      const creds = this.currentCredentials ?? this.resolveCredentials(this.token, this.defaultDomain);
      return `sip:${creds.identity}@${this.ownDomain.named ?? creds.domain}`;
    } catch {
      // No token yet, or one that names nobody.
      return undefined;
    }
  }

  private async sendText(to: string, body: string, contentType: string): Promise<void> {
    const { sip, userAgent: ua } = this;
    if (!sip || !ua || !this.registered) {
      throw new InvalidStateError('A text can be sent only while the device is registered.');
    }
    // The platform takes a text from the address it knows the device by.
    const from = sip.UserAgent.makeURI(this.textAddress() ?? '');
    const target = sip.UserAgent.makeURI(to);
    if (!target || !from) {
      throw new InvalidArgumentError(`Not an address a text can be sent to: ${to}`);
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(voiceMLError(ErrorCode.SignalingConnectionError, 'The platform did not say whether it took the text.'));
      }, TEXT_ANSWER_TIMEOUT_MS);
      void new sip.Messager(ua, target, body, contentType, { params: { fromUri: from } }).message({
        requestDelegate: {
          onAccept: () => {
            clearTimeout(timer);
            resolve();
          },
          onReject: ({ message }) => {
            clearTimeout(timer);
            reject(mapSipResponseError(message.statusCode ?? 0, message.reasonPhrase, message.getHeader('X-Twilio-Error')));
          },
        },
      });
    });
  }

  // The credentials for the next challenge: the current token, resolved
  // afresh, so a refreshed token reaches every request after updateToken().
  //
  // sip.js asks for them while it reads a challenge off the socket, where a
  // throw would reach nobody. A token that cannot be read leaves the last
  // one that could, which is enough to end what that one began.
  private requireCredentials(): SipCredentials {
    try {
      this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    } catch (error) {
      if (!this.currentCredentials) {
        throw error;
      }
    }

    return this.currentCredentials;
  }

  // Sends a REGISTER, or joins the one under way: a registrar is asked one
  // thing at a time, and sip.js refuses a second request while one is
  // unanswered.
  private sendRegister(): Promise<void> {
    this.registerGivenUp = false;
    if (!this.registerPromise) {
      const exchange = this.exchangeRegister().finally(() => {
        if (this.registerPromise === exchange) {
          this.registerPromise = undefined;
          this.abandonRegister = undefined;
          this.useWaitingToken();
        }
      });
      this.registerPromise = exchange;
    }

    return this.registerPromise;
  }

  /** Adds a one-shot claim only to the active, challenged REGISTER request. */
  private attachBridgeClaim(ua: UserAgent, request: Core.OutgoingRequestMessage): void {
    // A stale=true challenge reuses sip.js's message and extraHeaders. Never
    // let that become a second on-the-wire use of the consumed claim.
    request.extraHeaders = request.extraHeaders.filter((header) => !/^X-VoiceML-Bridge-Token:/i.test(header));
    if (!this.isBridgeRegisterRequest(ua, request)) return;
    this.bridgeRegisterer = undefined;
    const token = this.bridgeClaims.take(this.token, this.currentCredentials?.identity);
    if (token) {
      request.extraHeaders.push(`X-VoiceML-Bridge-Token: ${token}`);
    }
  }

  private isBridgeRegisterRequest(ua: UserAgent, request: Core.OutgoingRequestMessage): boolean {
    const reg = this.registerer;
    const registerRequest = (reg as unknown as { request?: Core.OutgoingRequestMessage } | undefined)?.request;
    return ua === this.userAgent && reg !== undefined && this.bridgeRegisterer === reg &&
      request.method === 'REGISTER' && registerRequest === request;
  }

  private async exchangeRegister(): Promise<void> {
    if (this.destroyed || !this.userAgent || !this.sip) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport is not available.');
    }

    const { Registered, Unregistered, Terminated } = this.sip.RegistererState;
    if (!this.registerer || this.registerer.state === Unregistered || this.registerer.state === Terminated) {
      this.registerer = this.createRegisterer(this.sip, this.userAgent);
    }

    const reg = this.registerer;
    await new Promise<void>((resolve, reject) => {
      let done = false;
      let unanswered: ReturnType<typeof setTimeout> | undefined;
      // The registerer is kept for the next exchange, and its listeners with
      // it: this one's are removed as it ends.
      const finish = (): void => {
        done = true;
        if (this.bridgeRegisterer === reg) this.bridgeRegisterer = undefined;
        clearTimeout(unanswered);
        reg.stateChange.removeListener(onChange);
        waitingChange(reg).removeListener(onChange);
      };
      const accepted = (): void => {
        // It is cleared as the request that answers a challenge is built,
        // which is when a claim is taken along.
        const authenticated = this.bridgeRegisterer !== reg;
        finish();
        this.registrationPolicy.accepted(this.token);
        if (this.contact && this.userAgent) {
          void this.removeBindings(this.userAgent, this.contact, this.contact.bind());
        }
        this.reconnectDelayMs = this.reconnectMinMs;
        this.registerNotBefore = 0;
        const wasRegistered = this.registered;
        this.registered = true;
        clearTimeout(this.keepTimer);
        this.restoring = false;
        this.log.debug(`Registered${wasRegistered ? ' again' : ''}`);
        resolve();
        this.releaseRegistrationWaiters();
        if (!wasRegistered) {
          this.emit('registered');
        }
        // Each authenticated registration can redeem one waiting call. Drain
        // distinct claims in order without sharing a token with a refresh,
        // and one that came after this request was built. A registrar that
        // asks for no credentials takes no claim: there it would never end.
        if (authenticated && this.bridgeClaims.size > 0) this.reregister();
      };
      const refused = (error: VoiceMLError): void => {
        finish();
        this.log.error(`REGISTER refused: ${error.message}`);
        reject(error);
        if (this.registered) {
          this.registered = false;
          this.emit('unregistered');
        }
      };

      this.abandonRegister = (error): void => {
        finish();
        reject(error);
      };

      // sip.js does not call the delegate for every answer. It drops a 200
      // that does not list this contact, and it repeats by itself, without
      // the delegate, a request refused as too brief (423). Its own state
      // says what came of those, once the delegate has had its turn.
      const onChange = (): void => {
        queueMicrotask(() => {
          if (done || reg !== this.registerer) {
            return;
          }
          if (reg.state === Unregistered) {
            this.discardRegisterer(reg);
            refused(
              voiceMLError(ErrorCode.SignalingConnectionError, 'The registrar gave no usable answer to the registration.'),
            );
          } else if (reg.state === Registered && !isWaiting(reg)) {
            accepted();
          }
        });
      };

      // The refresh sip.js sends by itself may be under way.
      const ready = isWaiting(reg) ? settled(reg) : undefined;
      const send = (): Promise<unknown> => {
        // It can have waited for another one's answer, and the transport be
        // over since: a REGISTER now would undo the un-REGISTER.
        if (done || this.destroyed) {
          return Promise.resolve();
        }
        const credential = this.token;
        const discoveryGeneration = this.events.currentGeneration;
        this.registrationPolicy.check(credential);
        clearRegistererAuthHeaders(reg);
        reg.stateChange.addListener(onChange);
        waitingChange(reg).addListener(onChange);
        this.contact?.offer();
        this.log.debug('REGISTER sent');
        this.bridgeRegisterer = reg;
        unanswered = setTimeout(() => this.liveness.check(), REGISTER_ANSWER_MS);
        return reg.register({
          requestOptions: { extraHeaders: this.edgeHintHeaders() },
          requestDelegate: {
            onAccept: (response) => {
              clearRegistererAuthHeaders(reg);
              // An answer to an exchange given up since is no news, including
              // any endpoint metadata it carries.
              if (reg !== this.registerer) {
                return;
              }
              this.ownDomain.registered(domainNamed(response.message.getHeader(DOMAIN_HEADER)));
              this.captureRoute(response.message);
              const endpoint = response.message.getHeader('X-VoiceML-Endpoint-Events');
              if (endpoint && discoveryGeneration === this.events.currentGeneration) {
                this.events.setEndpoint(endpoint);
              }
              accepted();
            },
            onReject: (response) => {
              clearRegistererAuthHeaders(reg);
              if (reg !== this.registerer) {
                return;
              }
              const status = response.message.statusCode ?? 403;
              let err = mapRegisterResponseError(
                status,
                response.message.reasonPhrase,
                response.message.getHeader('X-Twilio-Error'),
              );
              this.registerNotBefore = Date.now() + (retryAfter(response.message.getHeader('Retry-After')) ?? 0);
              if (credential === this.token) {
                err = this.registrationPolicy.rejected(status, err, credential);
                if (this.registrationPolicy.paused) this.clearReconnectTimer();
              } else {
                this.staleRefusal = err;
              }
              refused(err);
            },
          },
        });
      };

      (ready ? ready.then(send) : send()).catch((error: unknown) => {
        finish();
        reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
      });
    });
  }

  private createRegisterer(sip: SipModule, ua: UserAgent): Registerer {
    if (this.registerer) {
      this.discardRegisterer(this.registerer);
    }

    const reg = new sip.Registerer(ua, {
      expires: this.registerExpires,
      logConfiguration: false,
      extraHeaders: this.edgeHintHeaders(),
    });
    requireMembers('Registerer', reg, ['waiting', 'waitingChange', 'request', 'clearTimers']);

    // Each answer that leaves it registered, to the refreshes of sip.js too.
    // The registrar may grant less than the REGISTER asked for: the Contact
    // of its answer carries the binding's lifetime. It is read here alone,
    // for the transport's REGISTERs and the refreshes of sip.js alike. A 423
    // settles the request too, but sip.js sends the next one at once, in the
    // same turn: that settles nothing, and the Contacts are still the old ones.
    waitingChange(reg).addListener(() => {
      queueMicrotask(() => {
        if (!isWaiting(reg) && reg.state === sip.RegistererState.Registered) {
          this.registeredAt = Date.now();
          this.grantedExpires = grantedExpiryFor(reg.contacts, ua.contact.uri.user);
        }
      });
    });

    // sip.js refreshes the registration by itself and tells nobody when the
    // registrar refuses. Its state does: a registration that ends without
    // having been asked to is lost, and is asked for again. The reason, if
    // it lasts, is what that request is answered with.
    reg.stateChange.addListener((state) => {
      if (
        state === sip.RegistererState.Unregistered &&
        reg === this.registerer &&
        this.registered &&
        this.wantRegistered &&
        !this.registerPromise
      ) {
        this.discardRegisterer(reg);
        this.registrationEnded();
        this.scheduleReconnect();
      }
    });

    return reg;
  }

  private discardRegisterer(reg: Registerer): void {
    if (this.registerer === reg) {
      this.registerer = undefined;
    }
    void reg.dispose().catch(() => undefined);
  }

  // Gives up the REGISTER under way: its socket is gone, so its answer
  // cannot come, and sip.js would hold the registerer until the request
  // timed out. The next REGISTER is sent by a registerer of its own.
  private giveUpRegister(reason?: Error): void {
    const reg = this.registerer;
    if (!reg || !isWaiting(reg)) {
      return;
    }

    this.discardRegisterer(reg);

    const abandon = this.abandonRegister;
    this.registerPromise = undefined;
    this.abandonRegister = undefined;
    this.dropped = this.lostSocket(reason);
    abandon?.(this.dropped);
  }

  // A signaling socket that closed, or could not be opened, as an error of the
  // SDK: one that already is, as it is; what sip.js says of it, a 31005 in the
  // documented wording, which names no socket, with the words of sip.js kept
  // as the cause.
  private lostSocket(error: unknown): VoiceMLError {
    return isVoiceMLError(error) ? error : voiceMLError(ErrorCode.SignalingConnectionClosed, undefined, error);
  }

  // Lets go of what waited for an answer on the connection of a cached page. A
  // token for another identity may have waited for its REGISTER: the page
  // registers that identity when it is back, and not the old one again.
  private endCachedConnection(): void {
    this.socketFault = undefined;
    this.liveness.stop();
    this.subscriptions.socketLost();
    this.giveUpRegister(voiceMLError(ErrorCode.SignalingConnectionClosed, 'The cached page closed its connection.'));
    this.registered = false;
    this.restoring = false;
    this.abandonUnregister();
    this.useWaitingToken();
  }

  private onTransportDisconnect(error: Error | undefined, broken: boolean): void {
    if (this.closeBeforeResume) {
      // The intentional close can finish after pageshow has set suspended back
      // to false. It still belongs to the cached page, not the registration
      // being restored, so close out its old state without a public event.
      this.closeBeforeResume = undefined;
      this.endCachedConnection();
      return;
    }

    // The give-up reason, if any, was read into `error` by the caller: a
    // later, unrelated disconnect must not report it again.
    this.socketFault = undefined;
    this.liveness.stop();
    this.lostAt ??= Date.now();
    this.log.warn(`Disconnected${error ? `: ${error.message}` : ''}`);
    this.subscriptions.socketLost();
    const abandoned = this.registerPromise;
    this.giveUpRegister(error);
    // register() fails with the same error, for its caller to report.
    const told = this.registerCalls > 0 && abandoned !== undefined && this.registerPromise === undefined;

    // In the documented order: what happened, and then what it means.
    if (broken && !told) {
      this.emit('error', this.lostSocket(error));
    }

    this.callsLoseSignalling();
    this.registrationEnded();
    // The device is unregistered with its socket, which is what unregister()
    // waits for. sip.js would say so after 32 seconds.
    this.abandonUnregister();
    // A token for another identity may have waited for the REGISTER that went
    // down with the socket. The old identity is not registered again for it:
    // the change opens a socket of its own, and tries again if that fails.
    const ua = this.userAgent;
    this.useWaitingToken();
    if (ua === this.userAgent) {
      this.scheduleReconnect();
    }
  }

  private onIncomingInvite(ua: UserAgent, invitation: Invitation): void {
    if (ua !== this.userAgent) {
      // The registration is being given up: nobody is here to answer.
      void invitation.reject({ statusCode: 480 }).catch(() => undefined);
      return;
    }

    this.bridgeClaims.dropCall(invitation.request.callId);
    if (this.pushController?.noteInviteArrived(invitation.request.callId) === 'reject') {
      this.log.debug(`Rejected pushed call ${invitation.request.callId}: ended before INVITE`);
      void invitation.reject({ statusCode: 486, reasonPhrase: 'Busy Here' }).catch(() => undefined);
      return;
    }

    const call = SipTransportCall.fromInvitation(invitation, this.mediaConfig());
    this.trackCall(call);
    // Answered here from the moment the application accepts: the platform can
    // say so by push while the media of the call is still being set up.
    const accept = call.accept.bind(call);
    call.accept = (options) => {
      this.pushController?.noteAnswered(invitation.request.callId);
      return accept(options);
    };
    logCall(this.log, call, invitation, 'incoming');
    this.emit('incoming', call);
  }

  /** Whether a REGISTER is wanted, with a token worth sending. */
  private canRegister(): boolean {
    return this.wantRegistered && !this.registrationPolicy.paused;
  }

  /** Whether a call needs the socket, registered or not: one in progress, or one whose hangup is unsent. */
  private callsNeedSocket(): boolean {
    const now = Date.now();
    if (this.calls.size > 0 || this.unsent.some(({ until }) => until > now)) {
      return true;
    }
    // A subscription is kept by the NOTIFYs the platform sends on it.
    if (this.subscriptions.live) {
      return true;
    }
    for (const entries of this.retiringTerminations.values()) {
      if (entries.some(({ until }) => until > now)) {
        return true;
      }
    }
    return false;
  }

  /** Whether there is something for a reconnect to do. */
  private needsSocket(): boolean {
    if (this.destroyed || this.suspended) {
      return false;
    }
    // Without a user agent there is nothing to restore, and still a caller
    // may wait for the first connection.
    if (!this.userAgent) {
      return this.connectionWaiters.length > 0;
    }

    return this.canRegister() || this.lacksSocket();
  }

  /** Whether a call or a caller waits for a socket, whatever becomes of the registration. */
  private lacksSocket(): boolean {
    if (!this.userAgent) {
      return this.connectionWaiters.length > 0;
    }

    return !this.userAgent.isConnected() && (this.callsNeedSocket() || this.connectionWaiters.length > 0);
  }

  private scheduleReconnect(): void {
    if (!this.needsSocket()) {
      return;
    }
    const urgent = this.lacksSocket();
    if (this.reconnectTimer !== undefined) {
      if (!urgent || !this.waitsToRegister) {
        return;
      }
      this.clearReconnectTimer();
    }

    // The clock can have been set back since.
    const held = Math.min(this.registerNotBefore - Date.now(), MAX_RETRY_AFTER_MS);
    this.waitsToRegister = !urgent && held > 0;
    const delay = this.waitsToRegister ? held : this.nextDelay();
    this.log.debug(`Reconnecting in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptReconnect();
    }, delay);
  }

  private nextDelay(): number {
    const callWaits = this.calls.size > 0 && Date.now() - (this.lostAt ?? Date.now()) < this.maxCallSignalingTimeoutMs;
    const longest = callWaits ? Math.min(CALL_RECONNECT_MAX_MS, this.reconnectMaxMs) : this.reconnectMaxMs;
    const usual = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(usual * 2, longest);
    const change = this.reconnectJitter ? usual * RECONNECT_JITTER * (2 * Math.random() - 1) : 0;

    return Math.min(Math.round(usual + change), longest);
  }

  private async attemptReconnect(): Promise<void> {
    // One attempt at a time. Its failure is reported once and schedules the
    // next, whoever else asked for it.
    if (this.reconnecting || !this.needsSocket()) {
      return;
    }

    this.reconnecting = true;
    try {
      // A call needs the socket whatever the token is worth.
      if (!this.callsNeedSocket() && this.connectionWaiters.length === 0) {
        this.registrationPolicy.check(this.token);
      }
      await this.ensureConnected();
      // A register() that waited for this sends its own.
      if (!this.destroyed && this.canRegister() && this.patientRegisters === 0) {
        if (this.registerNotBefore > Date.now()) {
          this.reconnectDelayMs = this.reconnectMinMs;
          this.scheduleReconnect();
        } else {
          await this.restoreRegistration();
        }
      } else {
        this.reconnectDelayMs = this.reconnectMinMs;
      }
    } catch (error) {
      this.onRegisterFailed(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
    } finally {
      this.reconnecting = false;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  // The browser is online, or the page is shown, again. A socket that says it
  // is open may not be. This is no request of the application's: a page can be
  // shown many times over while a registrar asks to be left alone.
  private wake(): void {
    this.liveness.check();
    if (!this.userAgent?.isConnected() || !this.registered) {
      this.retryNow();
    }
  }

  private attachBrowserListeners(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !this.onWindowOnline) {
      this.onWindowOnline = () => this.wake();
      window.addEventListener('online', this.onWindowOnline);
    }

    if (
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function' &&
      !this.onVisibilityChange
    ) {
      this.onVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          this.wake();
        }
      };
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private detachBrowserListeners(): void {
    if (this.onWindowOnline && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.onWindowOnline);
      this.onWindowOnline = undefined;
    }

    if (
      this.onVisibilityChange &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.onVisibilityChange = undefined;
    }
  }
}

/** What a validated connectToken holds, or undefined when the call has none.
 * The raw option, already validated synchronously by the Device, is decoded
 * again here - cheap, and the transport's own copy of the same contract. */
function connectTokenOf(options: AcceptOptions | undefined): ConnectTokenEnvelope | undefined {
  const presented = (options as { connectToken?: unknown } | undefined)?.connectToken;
  if (typeof presented !== 'string' || presented === '') {
    return undefined;
  }

  try {
    return decodeConnectToken(presented);
  } catch {
    // The Device already threw for this fault; the transport never sees one.
    return undefined;
  }
}
