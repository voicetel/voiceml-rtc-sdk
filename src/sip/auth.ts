// Access-token SIP digest authentication and SIP error mapping.
//
// Platform design (platform task 485): the VoiceML access token itself is
// the SIP digest password. The client registers with username="<identity>",
// the token as the digest password, and the token appended to the
// Authorization header as an extra digest parameter (`token="<JWT>"`).
// OpenSIPS posts the raw Authorization header verbatim to register-auth,
// which verifies the JWT and recomputes the RFC 2617/7616 digest using the
// verified token as the password.

import type { Core, UserAgent } from 'sip.js' with { 'resolution-mode': 'import' };
import { ErrorCode, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import { decodeToken, isClientIdentity } from '../token.js';

/**
 * Checks that an object of sip.js has the members its type declarations keep
 * to themselves and this SDK goes by. They are those of 0.21.2, the version
 * the package asks for; another may have renamed them, and would then fail
 * in ways that say nothing of the reason.
 */
export function requireMembers(name: string, object: object, members: readonly string[]): void {
  const missing = members.filter((member) => !(member in object));
  if (missing.length > 0) {
    throw voiceMLError(
      ErrorCode.TransportError,
      `This version of sip.js is not supported: 0.21.2 is needed. ${name} has no ${missing.join(', ')}.`,
    );
  }
}

/**
 * The registration credentials derived from an access token.
 */
export interface SipCredentials {
  /** The client identity (SIP URI user and digest username). */
  identity: string;
  /** The SIP domain (registrar realm and URI host). */
  domain: string;
  /** The raw access token (used as both digest password and `token=` param). */
  token: string;
}

/**
 * Maps a raw access token to SIP registration credentials.
 */
export type CredentialsResolver = (token: string, defaultDomain: string) => SipCredentials;

/**
 * Default credential resolver: reads `grants.identity` from the JWT payload
 * and pairs it with the configured SIP domain and the token itself.
 */
export function resolveTokenCredentials(token: string, defaultDomain: string): SipCredentials {
  const claims = decodeToken(token);
  const identity = claims?.grants?.identity;
  if (!claims) {
    throw voiceMLError(ErrorCode.AccessTokenInvalid, 'Access token has no grants.identity claim.');
  }
  if (!isClientIdentity(identity)) throw voiceMLError(ErrorCode.InvalidClientName);

  return {
    identity,
    domain: defaultDomain,
    token,
  };
}

/**
 * Wraps a sip.js DigestAuthentication so it authenticates with the access
 * token as the digest password and appends `token="<JWT>"` to the serialized
 * Authorization / Proxy-Authorization header.
 *
 * The credentials are read through `getCredentials` every time the challenge
 * is answered, not once at construction: sip.js builds one credentials object
 * per client transaction at its first challenge and keeps it for every later
 * request through that transaction, so an object that captured the token
 * would go on signing with a stale token after `updateToken()`.
 */
export class TokenDigestAuthentication {
  private readonly inner: Core.DigestAuthentication;
  private readonly getCredentials: () => SipCredentials;

  constructor(inner: Core.DigestAuthentication, credentials: SipCredentials | (() => SipCredentials)) {
    requireMembers('DigestAuthentication', inner, ['ha1', 'username', 'password']);
    this.inner = inner;
    this.getCredentials = typeof credentials === 'function' ? credentials : (): SipCredentials => credentials;
  }

  get stale(): boolean | undefined {
    return this.inner.stale;
  }

  set stale(value: boolean | undefined) {
    this.inner.stale = value;
  }

  private adoptCurrent(): SipCredentials {
    const creds = this.getCredentials();

    // `username`, `password`, and `ha1` are plain instance properties on
    // sip.js's DigestAuthentication (private only in its type declaration);
    // sip.js reads them when it computes the digest response and serializes
    // the header.
    const fields = this.inner as unknown as {
      ha1: string | undefined;
      username: string | undefined;
      password: string | undefined;
    };

    fields.ha1 = undefined;
    fields.username = creds.identity;
    fields.password = creds.token;

    return creds;
  }

  authenticate(
    request: Core.OutgoingRequestMessage,
    challenge: unknown,
    body?: string,
  ): boolean {
    this.adoptCurrent();

    return this.inner.authenticate(request, challenge, body);
  }

  toString(): string {
    const creds = this.adoptCurrent();
    const base = this.inner.toString();

    // A JWT is base64url (letters, digits, `_`, `-`) joined by dots; quote it
    // and drop anything that could break out of the quoted string.
    const safeToken = creds.token.replace(/["\\\r\n]/g, '');

    return `${base}, token="${safeToken}"`;
  }
}

/**
 * Installs a dynamic authenticationFactory on a sip.js UserAgent so every
 * challenged SIP request (REGISTER, INVITE, MESSAGE, INFO) authenticates
 * with the latest token and carries `token="<JWT>"` in its digest header.
 */
export function installTokenAuthentication(userAgent: UserAgent, getCredentials: () => SipCredentials): void {
  requireMembers('UserAgentCore.configuration', userAgent.userAgentCore.configuration, ['authenticationFactory']);
  const baseFactory = userAgent.userAgentCore.configuration.authenticationFactory;
  userAgent.userAgentCore.configuration.authenticationFactory = (): Core.DigestAuthentication | undefined => {
    const inner = baseFactory();
    if (!inner) {
      return undefined;
    }
    return new TokenDigestAuthentication(inner, getCredentials) as unknown as Core.DigestAuthentication;
  };
}

/**
 * Maps a SIP failure response (and optional `X-Twilio-Error` header) into a
 * VoiceMLError carrying the matching -compatible numeric code.
 */
export function mapSipResponseError(
  statusCode: number,
  reasonPhrase?: string,
  errorHeader?: string,
): VoiceMLError {
  const detail = reasonPhrase ? `SIP ${statusCode} ${reasonPhrase}` : `SIP ${statusCode}`;

  if (errorHeader) {
    const parsed = Number.parseInt(errorHeader.trim(), 10);
    // The registrar uses 32202 for all bad credentials, including
    // expired tokens. Only an explicit expiry or the local exp is conclusive.
    if (parsed === 32202) return voiceMLError(ErrorCode.Authorization, detail);
    if (parsed === 20101 || parsed === 20104) return voiceMLError(parsed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return voiceMLError(parsed, detail);
    }
  }

  switch (statusCode) {
    case 401:
    case 403:
    case 407: {
      if (reasonPhrase && /expir/i.test(reasonPhrase)) {
        return voiceMLError(ErrorCode.AccessTokenExpired, detail);
      }
      return voiceMLError(ErrorCode.Authorization, detail);
    }
    case 404:
    case 410:
    case 480:
    case 486:
    case 600:
    case 603:
      return voiceMLError(ErrorCode.ConnectionDeclined, detail);
    case 408:
    case 504:
      return voiceMLError(ErrorCode.ConnectionTimeout, detail);
    case 429:
      return voiceMLError(ErrorCode.RateExceeded, detail);
    case 500:
    case 502:
    case 503:
      return voiceMLError(ErrorCode.SignalingConnectionError, detail);
    default:
      return voiceMLError(ErrorCode.UnknownError, detail);
  }
}
