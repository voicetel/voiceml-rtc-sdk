// RFC 8599 SIP Contact URI push-parameter validation and mutation helpers.
//
// Per RFC 8599 section 4.1.1 and VoiceML's OpenSIPS registrar, `pn-provider`,
// `pn-prid`, and `pn-param` MUST live on the Contact URI (inside `<sip:...>`),
// never as Contact header parameters. All values are validated against a safe
// SIP URI parameter character set so a malformed push token cannot inject SIP
// headers or corrupt the Contact URI.

import { InvalidArgumentError } from '../errors.js';
import type { PushContactUri, PushProvider, PushRegistration } from './types.js';

export const PN_PROVIDER_PARAM = 'pn-provider';
export const PN_PRID_PARAM = 'pn-prid';
export const PN_PARAM_PARAM = 'pn-param';

const VALID_PROVIDERS: ReadonlySet<string> = new Set<PushProvider>(['apns', 'fcm']);

// Safe subset of RFC 3261 `pvalue`: allows alphanumeric, FCM token characters
// (`:`, `-`, `_`), APNs hex tokens, and reverse-DNS topics (`.`), while
// rejecting control characters, whitespace, and SIP header/URI delimiters
// (`;`, `?`, `=`, `<`, `>`, `"`, `\`, `,`, `@`).
const SAFE_PARAM_VALUE_RE = /^[A-Za-z0-9\-_.!~*'():/+[\]$]+$/;

/**
 * Reports whether `value` is safe to place directly as an RFC 8599 SIP URI
 * parameter value without header or URI injection.
 */
export function isValidPushParamValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && SAFE_PARAM_VALUE_RE.test(value);
}

/**
 * Validates and normalizes a PushRegistration, returning `null` when absent.
 * Throws `InvalidArgumentError` when `provider`, `token`, or `param` is invalid.
 */
export function normalizePushRegistration(
  registration: PushRegistration | null | undefined,
): PushRegistration | null {
  if (registration === null || registration === undefined) {
    return null;
  }

  if (typeof registration !== 'object') {
    throw new InvalidArgumentError('Push registration must be an object or null.');
  }

  if (typeof registration.provider !== 'string' || !VALID_PROVIDERS.has(registration.provider)) {
    throw new InvalidArgumentError('Push registration provider must be "apns" or "fcm".');
  }

  const token = typeof registration.token === 'string' ? registration.token.trim() : '';
  if (!isValidPushParamValue(token)) {
    throw new InvalidArgumentError('Push registration token is empty or contains invalid SIP URI characters.');
  }

  const param = normalizedParam(registration);
  return param !== undefined
    ? { provider: registration.provider, token, param }
    : { provider: registration.provider, token };
}

// The pn-param of a registration, trimmed, or undefined when it has none.
function normalizedParam(registration: PushRegistration): string | undefined {
  if (registration.param === undefined || registration.param === '') {
    return undefined;
  }

  const trimmed = typeof registration.param === 'string' ? registration.param.trim() : '';
  if (!isValidPushParamValue(trimmed)) {
    throw new InvalidArgumentError('Push registration param contains invalid SIP URI characters.');
  }

  return trimmed;
}

/**
 * Reports whether two normalized push registrations carry identical parameters.
 */
export function pushRegistrationsEqual(
  left: PushRegistration | null | undefined,
  right: PushRegistration | null | undefined,
): boolean {
  if (!left && !right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return left.provider === right.provider && left.token === right.token && (left.param ?? '') === (right.param ?? '');
}

/**
 * Builds the RFC 8599 URI parameter map for `UserAgentOptions.contactParams`.
 * Returns an empty object when no registration is active.
 */
export function buildPushContactParams(
  registration: PushRegistration | null | undefined,
): Record<string, string> {
  const normalized = normalizePushRegistration(registration);
  if (!normalized) {
    return {};
  }

  const params: Record<string, string> = {
    [PN_PROVIDER_PARAM]: normalized.provider,
    [PN_PRID_PARAM]: normalized.token,
  };
  if (normalized.param !== undefined) {
    params[PN_PARAM_PARAM] = normalized.param;
  }
  return params;
}

/**
 * Applies or clears RFC 8599 push URI parameters on a SIP Contact URI in place.
 * Returns `true` when push parameters are present after the call, `false` when
 * cleared.
 */
export function applyPushContactParams(
  uri: PushContactUri,
  registration: PushRegistration | null | undefined,
): boolean {
  const normalized = normalizePushRegistration(registration);
  if (!normalized) {
    uri.deleteParam(PN_PROVIDER_PARAM);
    uri.deleteParam(PN_PRID_PARAM);
    uri.deleteParam(PN_PARAM_PARAM);
    return false;
  }

  uri.setParam(PN_PROVIDER_PARAM, normalized.provider);
  uri.setParam(PN_PRID_PARAM, normalized.token);
  if (normalized.param !== undefined) {
    uri.setParam(PN_PARAM_PARAM, normalized.param);
  } else {
    uri.deleteParam(PN_PARAM_PARAM);
  }
  return true;
}

/**
 * Redacts RFC 8599 `pn-prid` push tokens from diagnostic text or SIP traces.
 */
export function redactPushToken(text: unknown): string {
  let value: string;
  if (typeof text === 'string') {
    value = text;
  } else if (text instanceof Error) {
    value = `${text.name}: ${text.message}`;
  } else {
    try {
      value = String(text);
    } catch {
      value = Object.prototype.toString.call(text);
    }
  }
  return value.replace(/(\bpn-prid=)[^;>\s,"]+/gi, '$1<redacted>');
}
