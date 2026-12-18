// Access-token SIP digest authentication and SIP error mapping.
//
// By the platform's design the VoiceML access token itself is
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
  /** The account SID claim, when the resolver knows it; used to isolate event buffers. */
  account?: string | undefined;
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
    throw voiceMLError(ErrorCode.AccessTokenInvalidVoice, 'The access token cannot be read.');
  }
  // 's platform says 20101 of a token that grants nobody anything. An
  // identity that is there and malformed is another matter.
  if (identity === undefined) throw voiceMLError(ErrorCode.AccessTokenInvalidVoice);
  if (!isClientIdentity(identity)) throw voiceMLError(ErrorCode.InvalidClientName);

  return {
    identity,
    domain: defaultDomain,
    account: claims?.sub,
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
  private readonly onAuthenticated: ((request: Core.OutgoingRequestMessage) => void) | undefined;

  constructor(
    inner: Core.DigestAuthentication,
    credentials: SipCredentials | (() => SipCredentials),
    onAuthenticated?: (request: Core.OutgoingRequestMessage) => void,
  ) {
    requireMembers('DigestAuthentication', inner, ['ha1', 'username', 'password']);
    this.inner = inner;
    this.getCredentials = typeof credentials === 'function' ? credentials : (): SipCredentials => credentials;
    this.onAuthenticated = onAuthenticated;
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

    const authenticated = this.inner.authenticate(request, challenge, body);
    if (authenticated) this.onAuthenticated?.(request);
    return authenticated;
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
export function installTokenAuthentication(
  userAgent: UserAgent,
  getCredentials: () => SipCredentials,
  onAuthenticated?: (request: Core.OutgoingRequestMessage) => void,
): void {
  requireMembers('UserAgentCore.configuration', userAgent.userAgentCore.configuration, ['authenticationFactory']);
  const baseFactory = userAgent.userAgentCore.configuration.authenticationFactory;
  userAgent.userAgentCore.configuration.authenticationFactory = (): Core.DigestAuthentication | undefined => {
    const inner = baseFactory();
    if (!inner) {
      return undefined;
    }
    return new TokenDigestAuthentication(inner, getCredentials, onAuthenticated) as unknown as Core.DigestAuthentication;
  };
}

/** The codes of the failures that say no more than their status. */
const STATUS_CODES: ReadonlyMap<number, number> = new Map([
  [401, ErrorCode.Authorization],
  [403, ErrorCode.Authorization],
  [407, ErrorCode.Authorization],
  [404, ErrorCode.NotFound],
  [410, ErrorCode.ConnectionDeclined],
  [480, ErrorCode.ConnectionDeclined],
  [486, ErrorCode.BusyHere],
  [600, ErrorCode.ConnectionDeclined],
  [603, ErrorCode.Decline],
  [408, ErrorCode.ConnectionTimeout],
  [504, ErrorCode.ConnectionTimeout],
  [429, ErrorCode.RateExceeded],
  [500, ErrorCode.SignalingConnectionError],
  [502, ErrorCode.SignalingConnectionError],
  [503, ErrorCode.TemporarilyUnavailable],
]);

/** The error the platform names in its `X-Twilio-Error` header, if it does. */
function namedError(header: string | undefined, detail: string): VoiceMLError | undefined {
  const code = Number.parseInt(header?.trim() ?? '', 10);
  // The registrar uses 32202 for all bad credentials, including expired
  // tokens. Only an explicit expiry or the local exp is conclusive.
  if (code === 32202) return voiceMLError(ErrorCode.Authorization, detail);
  return tokenFault(code) ?? (code > 0 ? voiceMLError(code, detail) : undefined);
}

/**
 * A fault of the token itself. The signalling has numbers of its own for an
 * invalid and an expired one, 31204 and 31205. 's Device raises the
 * general ones in their place.
 */
function tokenFault(code: number): VoiceMLError | undefined {
  if (code === ErrorCode.AccessTokenInvalidVoice || code === ErrorCode.AccessTokenInvalid) {
    return voiceMLError(ErrorCode.AccessTokenInvalidVoice);
  }
  if (code === ErrorCode.AccessTokenExpiredVoice || code === ErrorCode.AccessTokenExpired) {
    return voiceMLError(ErrorCode.AccessTokenExpiredVoice);
  }
  return undefined;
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
  const named = namedError(errorHeader, detail);
  if (named) {
    return named;
  }

  const code = STATUS_CODES.get(statusCode) ?? ErrorCode.UnknownError;
  const expired = code === ErrorCode.Authorization && /expir/i.test(reasonPhrase ?? '');
  return expired ? voiceMLError(ErrorCode.AccessTokenExpiredVoice) : voiceMLError(code, detail);
}

/** The codes that describe a call's destination: a registration has none. */
const CALL_DESTINATION_CODES: ReadonlySet<number> = new Set([
  ErrorCode.ConnectionDeclined,
  ErrorCode.NotFound,
  ErrorCode.TemporarilyUnavailable,
  ErrorCode.BusyHere,
  ErrorCode.Decline,
]);

/**
 * Maps the refusal of a REGISTER or of an unregister. The call-destination
 * codes speak of a call's callee, and a registration has no callee: 
 * reports a failed registration with the codes of its signalling stream too,
 * never the 314xx codes of a call destination. Such a refusal is therefore
 * reported as 53000, with the message still naming the SIP status. The
 * faults of authorization, of the token, of rate and of timeout keep their
 * precise codes: those are registration-scoped in  as well.
 */
export function mapRegisterResponseError(
  statusCode: number,
  reasonPhrase?: string,
  errorHeader?: string,
): VoiceMLError {
  const error = mapSipResponseError(statusCode, reasonPhrase, errorHeader);
  if (!CALL_DESTINATION_CODES.has(error.code)) {
    return error;
  }

  const detail = reasonPhrase ? `SIP ${statusCode} ${reasonPhrase}` : `SIP ${statusCode}`;
  return voiceMLError(ErrorCode.SignalingConnectionError, detail);
}
