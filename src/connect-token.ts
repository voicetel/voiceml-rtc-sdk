// Manual reconnect: what 's Call.connectToken is (#160; the contract
// is voiceml-rtc-sdk #170's live capture, the platform half is callBroadcast
// #568, merged).
//
// The envelope is 's exactly (source-verified against  2.19.1,
// call.js:790-812 and device.js:664-675):
//
//   btoa(encodeURIComponent(JSON.stringify({
//     customParameters, parameters, signalingReconnectToken,
//   })))
//
// undefined when the call carries no credential or no CallSid. The errors are
// 's exact texts (device.js:672 'Cannot parse connectToken', :675
// 'Invalid connectToken'), thrown synchronously by connect().

import type { CallDirection } from './types.js';

/** The INVITE header the reconnect credential rides, in both directions. */
export const RECONNECT_HEADER = 'X-VoiceML-Reconnect';

/** The envelope a connectToken carries. */
export interface ConnectTokenEnvelope {
  customParameters: Record<string, string>;
  parameters: Record<string, string>;
  signalingReconnectToken: string;
}

/** The shape a Call's connectToken getter needs from its media. */
export interface ReconnectSource {
  /** The parameters the platform named the call with, CallSid included. */
  readonly parameters: Record<string, string>;
  /** The application's custom parameters, as the call reports them. */
  readonly customParameters: ReadonlyMap<string, string>;
  /** The reconnect credential the platform delivered with the call: present
   * when the platform sent one, absent otherwise. */
  readonly reconnectToken?: string | undefined;
}

/** encodeConnectToken builds the wire form 's Call.connectToken has. */
export function encodeConnectToken(source: ReconnectSource): string | undefined {
  const callSid = source.parameters?.CallSid;
  const token = source.reconnectToken;
  if (!token || !callSid) {
    return undefined;
  }

  const customParameters: Record<string, string> = {};
  for (const [key, value] of source.customParameters) {
    customParameters[key] = value;
  }

  const parameters: Record<string, string> = {};
  for (const [key, value] of Object.entries(source.parameters ?? {})) {
    parameters[key] = value;
  }

  // btoa(encodeURIComponent(JSON.stringify(x))) — the exact composition, so
  // a token 's own tooling could read is the one this emits.
  const json = JSON.stringify({ customParameters, parameters, signalingReconnectToken: token });

  return btoa(encodeURIComponent(json));
}

/** decodeConnectToken parses a presented connectToken, or throws 's
 * error: 'Cannot parse connectToken' for anything that is not the envelope
 * form, 'Invalid connectToken' for one without a CallSid or credential. */
export function decodeConnectToken(presented: string): ConnectTokenEnvelope {
  const parsed = parseEnvelope(presented);

  const envelope = parsed as Partial<ConnectTokenEnvelope>;
  const parameters = recordOf(envelope.parameters, 'parameters');
  if (typeof envelope.signalingReconnectToken !== 'string' || !envelope.signalingReconnectToken) {
    throw invalidConnectToken('Invalid connectToken');
  }
  if (!parameters || !parameters.CallSid) {
    throw invalidConnectToken('Invalid connectToken');
  }

  return {
    customParameters: recordOf(envelope.customParameters, 'customParameters') ?? {},
    parameters,
    signalingReconnectToken: envelope.signalingReconnectToken,
  };
}

/** parseEnvelope unwraps the base64-and-URI-encoded JSON, or throws the
 * parse error 's connect() throws. */
function parseEnvelope(presented: string): Record<string, unknown> {
  let json: string;
  let parsed: unknown;
  try {
    json = decodeURIComponent(atob(presented));
    parsed = JSON.parse(json);
  } catch {
    throw invalidConnectToken('Cannot parse connectToken');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidConnectToken('Cannot parse connectToken');
  }

  return parsed as Record<string, unknown>;
}

/** recordOf checks a field is a string-valued record, or undefined. */
function recordOf(value: unknown, what: string): Record<string, string> | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalidConnectToken(`Invalid connectToken: ${what}`);
  }

  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'string') {
      throw invalidConnectToken(`Invalid connectToken: ${what}`);
    }
    out[key] = item;
  }

  return out;
}

/** The error a connectToken fault throws: 's name, 's text. */
export function invalidConnectTokenError(message: string): Error {
  const error = new Error(message);
  error.name = 'InvalidArgumentError';
  return error;
}

function invalidConnectToken(message: string): Error {
  return invalidConnectTokenError(message);
}

/** The direction a call reports, for the envelope's callers. */
export type { CallDirection };
