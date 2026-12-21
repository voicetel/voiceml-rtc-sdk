// Reading an access token, for what the SDK needs to know about its own
// credential: when it expires, so that `tokenWillExpire` can be raised in
// time, and which identity it grants, which is who the device is.
//
// A token is read, never trusted: everything it says is checked by the
// platform when it is presented. Here it only tells the SDK when to ask
// for a new one.

/**
 * The claims of a token the SDK reads.
 */
export interface TokenClaims {
  /** When the token expires, in seconds since the epoch. */
  exp?: number;
  /** When the token begins to be valid, in seconds since the epoch. */
  nbf?: number;
  /** When the token was issued, in seconds since the epoch. */
  iat?: number;
  /** The key that signed the token. */
  iss?: string;
  /** The account the token is for. */
  sub?: string;
  grants?: {
    /** Who the client is. */
    identity?: string;
  };
}

/**
 * Decodes the claims of a token. Answers null for anything that is not a
 * token with a readable payload: the token is the server's to verify, and
 * an unreadable one here is one the platform will refuse there.
 */
export function decodeToken(token: string): TokenClaims | null {
  const part = token.split('.')[1];
  if (!part) {
    return null;
  }

  try {
    return JSON.parse(base64UrlDecode(part)) as TokenClaims;
  } catch {
    return null;
  }
}

/** Voice identity grammar shared with the registrar. */
export function isClientIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,121}$/.test(value);
}

/** The client a direct call rings: `client:alice` or `alice`, or undefined for anything else. */
export function directIdentity(to: unknown): string | undefined {
  const identity = typeof to === 'string' ? to.replace(/^client:/i, '') : undefined;
  return isClientIdentity(identity) ? identity : undefined;
}

/** Account SID grammar: `AC` plus 32 hex digits, in any case. */
const ACCOUNT_SID_PATTERN = /^AC[0-9a-f]{32}$/i;

/**
 * The registrar domain a token alone names: the account SID (`sub`) in
 * lower case under the managed suffix. The platform resolves the alias to
 * the account's client domain when the token registers, so a
 * device needs no domain of its own. Null when the token names no account.
 */
export function clientAliasDomain(token: string): string | null {
  const sub = decodeToken(token)?.sub;
  return typeof sub === 'string' && ACCOUNT_SID_PATTERN.test(sub)
    ? `${sub.toLowerCase()}.vml.voice.tel`
    : null;
}

/**
 * How long a token has left, in milliseconds, or null when it does not say.
 */
export function tokenLifetimeLeft(token: string, now: number): number | null {
  const exp = decodeToken(token)?.exp;
  if (typeof exp !== 'number' || Number.isNaN(exp)) {
    return null;
  }

  return exp * 1000 - now;
}

function base64UrlDecode(part: string): string {
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

  return new TextDecoder().decode(bytes);
}
