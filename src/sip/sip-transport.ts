// SIP-over-WebSocket transport implemented on sip.js 0.21.2.
//
// Owns the UserAgent, Registerer, reconnection backoff, browser online /
// visibility wake hooks, codec negotiation, ICE configuration, and the
// per-request access-token digest authentication hook.
//
// No socket is opened on construction or on updateToken(): a connection is
// established lazily on the first register() or connect().

import type {
  Invitation,
  Registerer,
  SessionDescriptionHandlerFactory,
  SessionDescriptionHandlerModifier,
  SessionDescriptionHandlerOptions,
  UserAgent,
  UserAgentOptions,
} from 'sip.js' with { 'resolution-mode': 'import' };
import { Emitter } from '../emitter.js';
import { ErrorCode, InvalidArgumentError, asVoiceMLError, voiceMLError } from '../errors.js';
import type { Transport, TransportCall, TransportEvents } from '../transport.js';
import { VERSION } from '../version.js';
import {
  installTokenAuthentication,
  mapSipResponseError,
  resolveTokenCredentials,
} from './auth.js';
import type { CredentialsResolver, SipCredentials } from './auth.js';
import { DEFAULT_CODEC_PREFERENCES, createCodecModifier } from './codecs.js';
import { SipTransportCall, encodeParamHeaders } from './sip-call.js';

type SipModule = typeof import('sip.js', { with: { 'resolution-mode': 'import' } });
let cachedSipModule: Promise<SipModule> | undefined;

function loadSipModule(): Promise<SipModule> {
  cachedSipModule ??= import('sip.js');
  return cachedSipModule;
}

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
const DEFAULT_REGISTER_EXPIRES = 600;
const DEFAULT_RECONNECT_MIN_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_DTMF_PAUSE_MS = 500;
const DEFAULT_OUTGOING_TARGET = 'client';

/**
 * Configuration for SipTransport.
 */
export interface SipTransportOptions {
  /** Secure WebSocket URI of the SIP edge (e.g. `wss://edge.voiceml.voicetel.com:8089/ws`). */
  server: string;

  /** SIP registrar domain for this client (e.g. `example.vml.voice.tel`). */
  domain: string;

  /**
   * Maps the raw access token to SIP digest credentials.
   * Defaults to `resolveTokenCredentials` (`grants.identity` + token as password).
   */
  credentials?: CredentialsResolver | undefined;

  /** ICE servers passed to WebRTC peer connections. Defaults to public STUN. */
  iceServers?: readonly RTCIceServer[] | undefined;

  /** Preferred audio codecs in priority order. Defaults to `['opus', 'pcmu', 'pcma']`. */
  codecPreferences?: readonly string[] | undefined;

  /** SIP REGISTER expiration interval in seconds. Defaults to 600. */
  registerExpires?: number | undefined;

  /** Initial reconnect backoff delay in milliseconds. Defaults to 1000. */
  reconnectMinMs?: number | undefined;

  /** Maximum reconnect backoff delay in milliseconds. Defaults to 30000. */
  reconnectMaxMs?: number | undefined;

  /** Pause duration for `w` in sendDigits(), in milliseconds. Defaults to 500. */
  dtmfPauseMs?: number | undefined;

  /** SIP User-Agent header value. */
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
}

function makeTargetUri(
  sip: SipModule,
  target: string,
  domain: string,
): ReturnType<SipModule['UserAgent']['makeURI']> {
  if (/^sips?:/i.test(target)) {
    return sip.UserAgent.makeURI(target);
  }
  const encodedUser = target.replace(/#/g, '%23');
  return sip.UserAgent.makeURI(`sip:${encodedUser}@${domain}`);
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

export class SipTransport extends Emitter<TransportEvents> implements Transport {
  private readonly server: string;
  private readonly defaultDomain: string;
  private readonly resolveCredentials: CredentialsResolver;
  private readonly iceServers: RTCIceServer[];
  private readonly codecModifier: SessionDescriptionHandlerModifier;
  private readonly sdhOptions: SessionDescriptionHandlerOptions;
  private readonly registerExpires: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly dtmfPauseMs: number;
  private readonly userAgentString: string;
  private readonly transportConstructor: UserAgentOptions['transportConstructor'] | undefined;
  private readonly extraTransportOptions: Record<string, unknown> | undefined;
  private readonly sessionDescriptionHandlerFactory: SessionDescriptionHandlerFactory | undefined;

  private token = '';
  private currentCredentials: SipCredentials | undefined;
  private sip: SipModule | undefined;
  private userAgent: UserAgent | undefined;
  private registerer: Registerer | undefined;
  private startPromise: Promise<void> | undefined;

  private wantRegistered = false;
  private registered = false;
  private destroyed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs: number;
  private onWindowOnline: (() => void) | undefined;
  private onVisibilityChange: (() => void) | undefined;

  constructor(options: SipTransportOptions) {
    super();

    if (!options || typeof options.server !== 'string' || options.server.trim().length === 0) {
      throw new InvalidArgumentError('SipTransport requires a non-empty `server` WebSocket URL.');
    }

    if (typeof options.domain !== 'string' || options.domain.trim().length === 0) {
      throw new InvalidArgumentError('SipTransport requires a non-empty `domain`.');
    }

    this.server = options.server;
    this.defaultDomain = options.domain;
    this.resolveCredentials = options.credentials ?? resolveTokenCredentials;
    this.iceServers = [...(options.iceServers ?? DEFAULT_ICE_SERVERS)];
    this.codecModifier = createCodecModifier(options.codecPreferences ?? DEFAULT_CODEC_PREFERENCES);
    this.sdhOptions = { constraints: { audio: true, video: false } };
    this.registerExpires = options.registerExpires ?? DEFAULT_REGISTER_EXPIRES;
    this.reconnectMinMs = options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.dtmfPauseMs = options.dtmfPauseMs ?? DEFAULT_DTMF_PAUSE_MS;
    this.userAgentString = options.userAgentString ?? `VoiceML-RTC-SDK/${VERSION}`;
    this.transportConstructor = options.transportConstructor;
    this.extraTransportOptions = options.transportOptions;
    this.sessionDescriptionHandlerFactory = options.sessionDescriptionHandlerFactory;
    this.reconnectDelayMs = this.reconnectMinMs;
  }

  updateToken(token: string): void {
    this.token = token;
    if (this.destroyed || !this.userAgent) {
      return;
    }

    // Re-resolve credentials so subsequent REGISTER/INVITE challenges use
    // the new token immediately, without tearing down active dialogs.
    try {
      this.currentCredentials = this.resolveCredentials(token, this.defaultDomain);
    } catch {
      return;
    }

    clearRegistererAuthHeaders(this.registerer);

    if (this.wantRegistered && this.userAgent.isConnected()) {
      void this.sendRegister().catch((error: unknown) => {
        if (!this.destroyed) {
          this.emit('error', asVoiceMLError(error, ErrorCode.Authorization));
        }
      });
    }
  }

  async register(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    const wasRetrying = this.reconnectTimer !== undefined;
    this.clearReconnectTimer();
    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    this.wantRegistered = true;

    try {
      await this.ensureConnected();
      await this.sendRegister();
    } catch (error) {
      // This attempt took the place of an automatic retry that was due:
      // when it fails, the retry is put back. An expired token has cleared
      // wantRegistered by now, and scheduleReconnect leaves it alone.
      if (wasRetrying) {
        this.scheduleReconnect();
      }

      throw error;
    }
  }

  async unregister(): Promise<void> {
    this.wantRegistered = false;
    this.clearReconnectTimer();

    if (!this.registerer) {
      if (this.registered) {
        this.registered = false;
        this.emit('unregistered');
      }
      return;
    }

    const reg = this.registerer;
    clearRegistererAuthHeaders(reg);
    await new Promise<void>((resolve, reject) => {
      void reg
        .unregister({
          requestDelegate: {
            onAccept: () => {
              clearRegistererAuthHeaders(reg);
              this.registered = false;
              this.emit('unregistered');
              resolve();
            },
            onReject: (response) => {
              clearRegistererAuthHeaders(reg);
              reject(
                mapSipResponseError(
                  response.message.statusCode ?? 500,
                  response.message.reasonPhrase,
                  response.message.getHeader('X-Twilio-Error'),
                ),
              );
            },
          },
        })
        .catch((error: unknown) => {
          reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
        });
    });
  }

  connect(params: Record<string, string>): TransportCall {
    const call = SipTransportCall.createOutgoing(params, {
      codecModifier: this.codecModifier,
      sdhOptions: this.sdhOptions,
      dtmfPauseMs: this.dtmfPauseMs,
    });

    if (this.destroyed) {
      call.failOutgoing(voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.'));
      return call;
    }

    void this.placeOutgoingCall(call, params);
    return call;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    this.wantRegistered = false;
    this.registered = false;
    this.clearReconnectTimer();
    this.detachBrowserListeners();

    const reg = this.registerer;
    this.registerer = undefined;
    if (reg) {
      void reg.dispose().catch(() => undefined);
    }

    const ua = this.userAgent;
    this.userAgent = undefined;
    this.startPromise = undefined;
    if (ua) {
      void ua.stop().catch(() => undefined);
    }

    this.removeAllListeners();
  }

  /**
   * Exposed for tests and observability: triggers an immediate reconnect check
   * (same path as browser `online` or wake from sleep).
   */
  reconnectNow(): void {
    if (this.destroyed || !this.wantRegistered || !this.userAgent) {
      return;
    }

    this.clearReconnectTimer();
    this.reconnectDelayMs = this.reconnectMinMs;
    void this.attemptReconnect();
  }

  private async placeOutgoingCall(call: SipTransportCall, params: Record<string, string>): Promise<void> {
    try {
      this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
      await this.ensureConnected();

      if (this.destroyed || !this.userAgent || !this.currentCredentials || !this.sip) {
        call.failOutgoing(voiceMLError(ErrorCode.TransportError, 'Transport is no longer available.'));
        return;
      }

      const targetName = params.To && params.To.length > 0 ? params.To : DEFAULT_OUTGOING_TARGET;
      const targetUri = makeTargetUri(this.sip, targetName, this.currentCredentials.domain);
      if (!targetUri) {
        call.failOutgoing(voiceMLError(ErrorCode.MalformedRequest, `Invalid call target: ${targetName}`));
        return;
      }

      const extraHeaders = encodeParamHeaders(params);
      const inviter = new this.sip.Inviter(this.userAgent, targetUri, {
        extraHeaders,
        sessionDescriptionHandlerModifiers: [this.codecModifier],
        sessionDescriptionHandlerOptions: this.sdhOptions,
      });

      call.startOutgoing(inviter);
    } catch (error) {
      call.failOutgoing(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    const sip = this.sip ?? (await loadSipModule());
    this.sip = sip;

    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    if (!this.userAgent) {
      this.createUserAgent(sip);
    }

    const ua = this.userAgent!;
    if (ua.isConnected()) {
      return;
    }

    if (!this.startPromise) {
      // start() connects only a user agent that is not started yet. On one
      // whose socket dropped, or whose first connection failed, it returns
      // without connecting, and reconnect() is what opens the socket.
      const opening = ua.state === sip.UserAgentState.Started ? ua.reconnect() : ua.start();
      this.startPromise = opening
        .catch((error: unknown) => {
          throw asVoiceMLError(error, ErrorCode.SignalingConnectionError);
        })
        .finally(() => {
          this.startPromise = undefined;
        });
    }

    await this.startPromise;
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
      gracefulShutdown: false,
      logBuiltinEnabled: false,
      logConfiguration: false,
      logLevel: 'error',
      transportOptions: {
        server: this.server,
        ...(this.extraTransportOptions ?? {}),
      },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: {
          iceServers: this.iceServers,
        },
      },
      delegate: {
        onDisconnect: (error?: Error) => {
          this.onTransportDisconnect(error);
        },
        onInvite: (invitation: Invitation) => {
          this.onIncomingInvite(invitation);
        },
      },
    };

    if (this.transportConstructor) {
      uaOptions.transportConstructor = this.transportConstructor;
    }

    if (this.sessionDescriptionHandlerFactory) {
      uaOptions.sessionDescriptionHandlerFactory = this.sessionDescriptionHandlerFactory;
    }

    const ua = new sip.UserAgent(uaOptions);
    installTokenAuthentication(ua, () => this.requireCredentials());

    this.userAgent = ua;
    this.attachBrowserListeners();
  }

  // The credentials for the next challenge: the current token, resolved
  // afresh, so a refreshed token reaches every request after updateToken().
  private requireCredentials(): SipCredentials {
    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    return this.currentCredentials;
  }

  private async sendRegister(): Promise<void> {
    if (this.destroyed || !this.userAgent || !this.sip) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport is not available.');
    }

    if (!this.registerer || this.registerer.state === this.sip.RegistererState.Terminated) {
      const reg = new this.sip.Registerer(this.userAgent, {
        expires: this.registerExpires,
        logConfiguration: false,
      });
      this.registerer = reg;
    }

    const reg = this.registerer;
    clearRegistererAuthHeaders(reg);
    await new Promise<void>((resolve, reject) => {
      void reg
        .register({
          requestDelegate: {
            onAccept: () => {
              clearRegistererAuthHeaders(reg);
              this.reconnectDelayMs = this.reconnectMinMs;
              const wasRegistered = this.registered;
              this.registered = true;
              if (!wasRegistered) {
                this.emit('registered');
              }
              resolve();
            },
            onReject: (response) => {
              clearRegistererAuthHeaders(reg);
              const err = mapSipResponseError(
                response.message.statusCode ?? 403,
                response.message.reasonPhrase,
                response.message.getHeader('X-Twilio-Error'),
              );
              if (err.code === ErrorCode.AccessTokenExpired) {
                // Stop retrying with an expired token until updateToken() is called.
                this.wantRegistered = false;
                this.clearReconnectTimer();
              }
              if (this.registered) {
                this.registered = false;
                this.emit('unregistered');
              }
              reject(err);
            },
          },
        })
        .catch((error: unknown) => {
          reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
        });
    });
  }

  private onTransportDisconnect(error?: Error): void {
    if (this.destroyed) {
      return;
    }

    if (this.registered) {
      this.registered = false;
      this.emit('unregistered');
    }

    if (error) {
      this.emit('error', voiceMLError(ErrorCode.SignalingConnectionClosed, error.message, error));
    }

    if (this.wantRegistered) {
      this.scheduleReconnect();
    }
  }

  private onIncomingInvite(invitation: Invitation): void {
    if (this.destroyed) {
      return;
    }

    const call = SipTransportCall.fromInvitation(invitation, {
      codecModifier: this.codecModifier,
      sdhOptions: this.sdhOptions,
      dtmfPauseMs: this.dtmfPauseMs,
    });
    this.emit('incoming', call);
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.wantRegistered || this.reconnectTimer !== undefined) {
      return;
    }

    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.reconnectMaxMs);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptReconnect();
    }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    if (this.destroyed || !this.wantRegistered || !this.userAgent) {
      return;
    }

    try {
      await this.ensureConnected();
      if (!this.destroyed && this.wantRegistered) {
        await this.sendRegister();
      }
    } catch (error) {
      if (this.destroyed) {
        return;
      }
      const mapped = asVoiceMLError(error, ErrorCode.SignalingConnectionError);
      this.emit('error', mapped);
      if (this.wantRegistered && mapped.code !== ErrorCode.AccessTokenExpired) {
        this.scheduleReconnect();
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private attachBrowserListeners(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !this.onWindowOnline) {
      this.onWindowOnline = () => {
        if (this.wantRegistered && this.userAgent && !this.userAgent.isConnected()) {
          this.reconnectNow();
        }
      };
      window.addEventListener('online', this.onWindowOnline);
    }

    if (
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function' &&
      !this.onVisibilityChange
    ) {
      this.onVisibilityChange = () => {
        if (
          document.visibilityState === 'visible' &&
          this.wantRegistered &&
          this.userAgent &&
          (!this.userAgent.isConnected() || !this.registered)
        ) {
          this.reconnectNow();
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
