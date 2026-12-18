// The errors the SDK raises, in the shape of the errors 's Voice SDKs
// raise: a numeric code, the name of the fault, a description of what it
// means, an explanation of when it is seen, the likely causes and the
// remedies.
//
// The codes and names are 's, so that code written to handle one of
// its errors handles ours without change. The descriptions here are our
// own words for the same faults, but for 20101 and 20104: the platform gives
// these as 's does, and they read exactly as 's SDK has them, name
// included, for code and tests that compare the message.

/**
 * What an error is: everything a handler may want to know, and all that
 * an error of the SDK carries besides a message.
 */
export interface ErrorDefinition {
  readonly code: number;
  readonly name: string;
  readonly description: string;
  readonly explanation: string;
  readonly causes: readonly string[];
  readonly solutions: readonly string[];
}

const GENERAL = 'A general error. The message carries what is known.';
const SIGNALLING = 'Signalling is the connection the SDK keeps with the platform to set calls up and take them down.';

const SIGNALLING_SOLUTIONS = ['Check the network connection.', 'Register again; the SDK reconnects on its own.'];

/**
 * The error codes, by name. Each is the `code` of the error it names.
 */
export const ErrorCode = {
  UnknownError: 31000,
  ApplicationNotFound: 31001,
  ConnectionDeclined: 31002,
  ConnectionTimeout: 31003,
  SignalingConnectionClosed: 31005,
  CallCancelled: 31008,
  TransportError: 31009,
  MalformedRequest: 31100,
  MissingParameterArray: 31101,
  AuthorizationTokenMissing: 31102,
  MaxParameterLengthExceeded: 31103,
  InvalidBridgeToken: 31104,
  InvalidClientName: 31105,
  ReconnectParameterInvalid: 31107,
  AccessTokenInvalidVoice: 20101,
  AccessTokenExpiredVoice: 20104,
  AuthenticationFailed: 20151,
  Authorization: 31201,
  AccessTokenSignatureValidationFailed: 31202,
  NoValidAccount: 31203,
  AccessTokenInvalid: 31204,
  AccessTokenExpired: 31205,
  RateExceeded: 31206,
  AccessTokenExpirationTooLong: 31207,
  ReconnectAttempt: 31209,
  CallMessageEventTypeInvalid: 31210,
  PayloadSizeExceeded: 31212,
  BadRequest: 31400,
  MicrophonePermissionDenied: 31401,
  MicrophoneAcquisitionFailed: 31402,
  NotFound: 31404,
  TemporarilyUnavailable: 31480,
  BusyHere: 31486,
  Decline: 31603,
  SignalingConnectionError: 53000,
  SignalingConnectionDisconnected: 53001,
  ClientLocalDescFailed: 53400,
  ClientRemoteDescFailed: 53402,
  MediaConnectionFailed: 53405,
} as const;

/**
 * A map from error code to everything known about the error.
 */
export type ErrorCodeMap = typeof ErrorCode;

/**
 * Every code the SDK raises.
 */
export type KnownErrorCode = ErrorCodeMap[keyof ErrorCodeMap];

const TOKEN_SOLUTIONS = [
  'Mint the token on your server, with the account, an API key of that account and its secret.',
  'Mint a fresh token and pass it to device.updateToken().',
];

// The names a browser gives the failure of getUserMedia: first when the user
// or the browser did not allow it, then when it was allowed and the microphone
// could not be had. The last three are those of older browsers.
const PERMISSION_DENIED = ['NotAllowedError', 'PermissionDeniedError'];
const ACQUISITION_FAILED = [
  'NotFoundError',
  'NotReadableError',
  'OverconstrainedError',
  'SecurityError',
  'AbortError',
  'DevicesNotFoundError',
  'TrackStartError',
  'ConstraintNotSatisfiedError',
];

const definitions: Record<KnownErrorCode, ErrorDefinition> = {
  [ErrorCode.UnknownError]: {
    code: 31000,
    name: 'UnknownError',
    description: GENERAL,
    explanation: 'Raised when no more precise error applies.',
    causes: [],
    solutions: ['Read the message, and the original error if there is one.'],
  },
  [ErrorCode.ApplicationNotFound]: {
    code: 31001,
    name: 'ApplicationNotFoundError',
    description: 'The application the token names does not exist.',
    explanation: 'Raised when a call is placed with a token whose outgoing application cannot be found.',
    causes: ['The application was deleted.', 'The token was minted with a wrong application SID.'],
    solutions: ['Check the application SID the token is minted with.'],
  },
  [ErrorCode.ConnectionDeclined]: {
    code: 31002,
    name: 'ConnectionDeclinedError',
    description: 'The call was declined.',
    explanation: 'Raised when the party being called, or the platform on its behalf, declines the call.',
    causes: ['The callee declined.', 'The destination refuses the call.'],
    solutions: ['Try the call again later, or with another destination.'],
  },
  [ErrorCode.ConnectionTimeout]: {
    code: 31003,
    name: 'ConnectionTimeoutError',
    description: 'The connection timed out.',
    explanation: 'Raised when the call is not answered, or the media connection is not established, in time.',
    causes: ['The callee did not answer.', 'A firewall or a NAT blocked the media.'],
    solutions: ['Try the call again.', 'Check the network, and any firewall between the client and the platform.'],
  },
  [ErrorCode.SignalingConnectionClosed]: {
    code: 31005,
    name: 'ConnectionError',
    description: 'The connection to the signaling server closed unexpectedly.',
    // 's own words, which name no socket. Its SDK raises this of a
    // connection it did not close, and so does this where sip.js reports one.
    explanation: 'A connection error occurred during the call',
    causes: ['The network dropped.', 'The signaling server restarted or closed the connection.'],
    solutions: SIGNALLING_SOLUTIONS,
  },
  [ErrorCode.TransportError]: {
    code: 31009,
    name: 'TransportError',
    description: 'No transport is available to send or receive messages.',
    explanation: 'Raised when the SDK has no connection to send on.',
    causes: ['The network is down.', 'The browser blocked the connection.'],
    solutions: SIGNALLING_SOLUTIONS,
  },
  [ErrorCode.MalformedRequest]: {
    code: 31100,
    name: 'MalformedRequestError',
    description: 'The request was malformed.',
    explanation: 'Raised for a signaling request the platform could not read.',
    causes: ['The client sent a request the platform does not recognise.'],
    solutions: ['Update the SDK.'],
  },
  [ErrorCode.MissingParameterArray]: {
    code: 31101,
    name: 'MissingParameterArrayError',
    description: 'The request is missing its parameters.',
    explanation: 'Raised when a request reaches the platform without the parameters it needs.',
    causes: ['The client sent an incomplete request.'],
    solutions: ['Update the SDK.'],
  },
  [ErrorCode.AuthorizationTokenMissing]: {
    code: 31102,
    name: 'AuthorizationTokenMissingError',
    description: 'The access token is missing from the request.',
    explanation: 'Raised when a request reaches the platform with no token.',
    causes: ['No token was given to the SDK.'],
    solutions: TOKEN_SOLUTIONS,
  },
  [ErrorCode.MaxParameterLengthExceeded]: {
    code: 31103,
    name: 'MaxParameterLengthExceededError',
    description: 'The parameters are too long.',
    explanation: 'Raised when the parameters given to connect() together exceed 800 bytes.',
    causes: ['Too much, or too long, data was passed as parameters.'],
    solutions: ['Pass a short identifier and let the application look the rest up.'],
  },
  [ErrorCode.InvalidBridgeToken]: {
    code: 31104,
    name: 'InvalidBridgeTokenError',
    description: 'The call could not be rejoined.',
    explanation: 'Raised when a call is rejoined with a token that no longer admits it.',
    causes: ['The call has ended.', 'The token belongs to another call.'],
    solutions: ['Place the call again.'],
  },
  [ErrorCode.InvalidClientName]: {
    code: 31105,
    name: 'InvalidClientNameError',
    description: 'The identity is not valid.',
    explanation: 'Raised when the token carries an identity that is empty, longer than 121 characters, or has a character other than a letter, a digit or an underscore.',
    causes: ['The token was minted with an invalid identity.'],
    solutions: ['Mint the token with an identity of letters, digits and underscores only.'],
  },
  [ErrorCode.ReconnectParameterInvalid]: {
    code: 31107,
    name: 'ReconnectParameterInvalidError',
    description: 'The reconnect token names a call this device cannot take.',
    explanation: 'Raised when a call is taken over with a connectToken that names another account or identity, or a call that is no longer waiting.',
    causes: ['The connectToken is another call\'s.', 'The call has ended.'],
    solutions: ['Place the call again, or wait for it to ring this device.'],
  },
  [ErrorCode.AccessTokenInvalidVoice]: {
    code: 20101,
    name: 'AccessTokenInvalid',
    description: 'Invalid access token',
    explanation: 'Twilio was unable to validate your Access Token',
    causes: [],
    solutions: [],
  },
  [ErrorCode.AccessTokenExpiredVoice]: {
    code: 20104,
    name: 'AccessTokenExpired',
    description: 'Access token expired or expiration date invalid',
    explanation: 'The Access Token provided to the Twilio API has expired, the expiration time specified in the token was invalid, or the expiration time specified was too far in the future',
    causes: [],
    solutions: [],
  },
  [ErrorCode.AuthenticationFailed]: {
    code: 20151,
    name: 'AuthenticationFailed',
    description: 'The platform could not check the credentials.',
    explanation: 'Raised when the platform refuses a request because the credentials do not check out.',
    causes: ['The token was minted with a wrong key or secret.'],
    solutions: TOKEN_SOLUTIONS,
  },
  [ErrorCode.Authorization]: {
    code: 31201,
    name: 'AuthorizationError',
    description: 'The request was not authorized.',
    explanation: 'Raised when the platform refuses a request for a reason it does not state more precisely.',
    causes: ['The token does not grant what the request needs.'],
    solutions: TOKEN_SOLUTIONS,
  },
  [ErrorCode.AccessTokenSignatureValidationFailed]: {
    code: 31202,
    name: 'AccessTokenSignatureValidationFailed',
    description: 'The signature of the access token failed validation.',
    explanation: 'Raised when the token was not signed with the secret of the key it names, or was changed after it was signed.',
    causes: ['The token was minted with a wrong secret.', 'The token was altered.'],
    solutions: TOKEN_SOLUTIONS,
  },
  [ErrorCode.NoValidAccount]: {
    code: 31203,
    name: 'NoValidAccountError',
    description: 'The account is not valid.',
    explanation: 'Raised when the token is for an account that does not exist, is disabled, or does not own the endpoint the client reached.',
    causes: ['The token was minted for the wrong account.', 'The account is disabled.'],
    solutions: ['Check the account the token is minted for.'],
  },
  [ErrorCode.AccessTokenInvalid]: {
    code: 31204,
    name: 'InvalidJWTTokenError',
    description: 'The access token is not valid.',
    explanation: 'Raised when the token cannot be read, is not yet valid, or lacks a grant a client needs.',
    causes: ['The token is not a token this platform issued.', 'The token has no identity grant, or no voice grant.'],
    solutions: TOKEN_SOLUTIONS,
  },
  [ErrorCode.AccessTokenExpired]: {
    code: 31205,
    name: 'JWTTokenExpiredError',
    description: 'The access token has expired.',
    explanation: 'Raised when the token is past its expiry. The SDK stops trying to register until it is given a new token.',
    causes: ['The token expired before it was replaced.'],
    solutions: ['Mint a fresh token and pass it to device.updateToken(), before or after a call rather than during one.'],
  },
  [ErrorCode.RateExceeded]: {
    code: 31206,
    name: 'RateExceededError',
    description: 'Too many requests.',
    explanation: 'Raised when the client sends more requests than it is allowed to in the time.',
    causes: ['The application is retrying too quickly.'],
    solutions: ['Slow the requests down, and retry with backoff.'],
  },
  [ErrorCode.AccessTokenExpirationTooLong]: {
    code: 31207,
    name: 'JWTTokenExpirationTooLongError',
    description: 'The access token lives too long.',
    explanation: 'Raised when the token expires more than 24 hours after it was issued.',
    causes: ['The token was minted with too long a lifetime.'],
    solutions: ['Mint the token with a lifetime of 24 hours or less, and the shortest that serves.'],
  },
  [ErrorCode.ReconnectAttempt]: {
    code: 31209,
    name: 'ReconnectAttemptError',
    description: 'Reconnect attempt is not authorized.',
    explanation: 'Raised when a call is taken over with a connectToken that another identity was given.',
    causes: ['The access tokens of the two devices name different identities.'],
    solutions: ['Give both devices an access token of the same identity.'],
  },
  [ErrorCode.CallMessageEventTypeInvalid]: {
    code: 31210,
    name: 'CallMessageEventTypeInvalidError',
    description: 'The message is not of a type the platform takes.',
    explanation: 'Raised when sendMessage() carries a messageType or a contentType other than the one supported value each has.',
    causes: ['A wrong messageType.', 'A wrong contentType.'],
    solutions: ['Send messageType: "user-defined-message" and contentType: "application/json".'],
  },
  [ErrorCode.PayloadSizeExceeded]: {
    code: 31212,
    name: 'PayloadSizeExceededError',
    description: 'The message is larger than the platform takes.',
    explanation: 'Raised when the content of sendMessage() exceeds the size limit of the platform.',
    causes: ['The content is too large.'],
    solutions: ['Send a smaller content, or a link to it.'],
  },
  [ErrorCode.MicrophonePermissionDenied]: {
    code: 31401,
    name: 'PermissionDeniedError',
    description: 'The microphone could not be used.',
    explanation: 'Raised when the browser did not let the SDK use the microphone.',
    causes: ['The user denied access to the microphone.', 'The page is not served over HTTPS, which a browser requires for the microphone.'],
    solutions: ['Ask the user to allow the microphone for the page.', 'Serve the page over HTTPS, or from localhost.'],
  },
  [ErrorCode.MicrophoneAcquisitionFailed]: {
    code: 31402,
    name: 'AcquisitionFailedError',
    description: 'The microphone could not be opened.',
    explanation: 'Raised when the microphone was allowed and could not be opened all the same.',
    causes: [
      'There is no microphone, or not the one that was chosen.',
      'No microphone meets the audio constraints that were set.',
      'Another application or the system holds the microphone.',
    ],
    solutions: ['Check that the microphone is connected, and choose another.', 'Set fewer audio constraints.'],
  },
  [ErrorCode.BadRequest]: {
    code: 31400,
    name: 'BadRequest',
    description: 'The platform could not read the request.',
    explanation: 'Raised when the platform answers a request with a refusal it does not name more precisely.',
    causes: ['The request is not one the platform reads.'],
    solutions: ['Check the parameters of the request.'],
  },
  [ErrorCode.NotFound]: {
    code: 31404,
    name: 'NotFound',
    description: 'The destination does not exist.',
    explanation: 'Raised when the platform answers 404: no one is at the destination.',
    causes: ['The destination is not registered, or not found.'],
    solutions: ['Check the destination.'],
  },
  [ErrorCode.TemporarilyUnavailable]: {
    code: 31480,
    name: 'TemporarilyUnavailable',
    description: 'The destination is temporarily unavailable.',
    explanation: 'Raised when the platform answers 503: the destination cannot take the call now.',
    causes: ['The destination is busy, or offline for a moment.'],
    solutions: ['Try again in a moment.'],
  },
  [ErrorCode.BusyHere]: {
    code: 31486,
    name: 'BusyHere',
    description: 'The destination is busy.',
    explanation: 'Raised when the platform answers 486: the destination declined with busy.',
    causes: ['The destination is on another call.'],
    solutions: ['Try again later.'],
  },
  [ErrorCode.Decline]: {
    code: 31603,
    name: 'Decline',
    description: 'The destination declined the call.',
    explanation: 'Raised when the platform answers 603: the destination declined.',
    causes: ['The destination declined.'],
    solutions: ['Try again later.'],
  },
  [ErrorCode.SignalingConnectionError]: {
    code: 53000,
    name: 'ConnectionError',
    description: 'The signaling connection could not be established.',
    explanation: `${SIGNALLING} Raised when it cannot be opened, or is not answered, in time.`,
    causes: ['The network is down or blocks the connection.', 'A proxy or a firewall closes secure WebSockets.'],
    solutions: SIGNALLING_SOLUTIONS,
  },
  [ErrorCode.CallCancelled]: {
    code: 31008,
    name: 'CallCancelledError',
    description: 'The call was cancelled.',
    explanation: 'Unable to answer because the call has ended.',
    causes: [
      'The incoming call was cancelled because it was not answered in time or it was accepted/rejected by another application instance registered with the same identity.',
      'A preflight test was stopped with stop().',
    ],
    solutions: ['Register another instance of the same identity if the call is to be taken there.', 'Let a preflight test run to its end, or stop it and read the failed event.'],
  },
  [ErrorCode.SignalingConnectionDisconnected]: {
    code: 53001,
    name: 'ConnectionDisconnected',
    description: 'The signalling connection of a call disconnected unexpectedly.',
    explanation: 'Raised while the SDK restores the signalling connection of a call.',
    causes: ['The network dropped.'],
    solutions: SIGNALLING_SOLUTIONS,
  },
  [ErrorCode.ClientLocalDescFailed]: {
    code: 53400,
    name: 'ClientLocalDescFailed',
    description: 'The local media description could not be made.',
    explanation: 'Raised when the browser cannot set the local description of the media connection.',
    causes: ['The browser refused the media offer.'],
    solutions: ['Check the microphone, and the browser.'],
  },
  [ErrorCode.ClientRemoteDescFailed]: {
    code: 53402,
    name: 'ClientRemoteDescFailed',
    description: 'The remote media description could not be used.',
    explanation: 'Raised when the browser cannot set the remote description of the media connection.',
    causes: ['The remote description is not one the browser takes.'],
    solutions: ['Check the browser, and the network.'],
  },
  [ErrorCode.MediaConnectionFailed]: {
    code: 53405,
    name: 'ConnectionError',
    description: 'The media connection failed.',
    explanation: 'Raised when the audio could not flow, or stopped flowing, between the client and the platform.',
    causes: ['A firewall or a NAT blocked the media.', 'The network dropped.'],
    solutions: ['Check the network, and any firewall between the client and the platform.'],
  },
};

/**
 * An error of the SDK, with the shape of 's.
 */
export class VoiceMLError extends Error {
  readonly code: number;
  readonly description: string;
  readonly explanation: string;
  readonly causes: readonly string[];
  readonly solutions: readonly string[];
  declare readonly originalError?: unknown | undefined;

  constructor(definition: ErrorDefinition, message?: string, originalError?: unknown) {
    const text = typeof message === 'string' && message !== '' ? message : definition.explanation;

    super(`${definition.name} (${definition.code}): ${text}`);
    this.name = definition.name;
    this.code = definition.code;
    this.description = definition.description;
    this.explanation = definition.explanation;
    this.causes = definition.causes;
    this.solutions = definition.solutions;

    if (originalError !== undefined) {
      this.originalError = originalError;
    }
  }
}

// A receiver declining a ringing client call is reported by the Call alone.
// Keep the SIP failure available for diagnostics without changing the public code.
export class ClientRejectionError extends VoiceMLError {
  constructor(cause: VoiceMLError) {
    super(definitions[ErrorCode.UnknownError], undefined, cause);
  }
}

// The three below are faults of the code that calls the SDK, not of a call or
// a connection. They are thrown, or reject a promise, and no `error` event
// carries them. As in 's SDK they are plain errors: no code, and the
// message as it is.

/**
 * A method was called on an object whose state does not allow it.
 */
export class InvalidStateError extends Error {
  override readonly name = 'InvalidStateError';
}

/**
 * A method was called with an argument it does not take.
 */
export class InvalidArgumentError extends Error {
  override readonly name = 'InvalidArgumentError';
}

/**
 * The browser cannot do what was asked.
 */
export class NotSupportedError extends Error {
  override readonly name = 'NotSupportedError';
}

/**
 * Builds the error for a code. A code that is not known gives the general
 * error, carrying the message, so that a fault the platform reports with a
 * code this SDK has not seen is still reported and not lost.
 */
export function voiceMLError(code: number, message?: string, originalError?: unknown): VoiceMLError {
  const definition: ErrorDefinition = code in definitions ? definitions[code as KnownErrorCode] : definitions[ErrorCode.UnknownError];

  return new VoiceMLError(definition, message, originalError);
}

/**
 * Reports whether error is one with a code: what an `error` event carries.
 * The errors for a misuse of the SDK, such as InvalidStateError, are not.
 */
export function isVoiceMLError(error: unknown): error is VoiceMLError {
  return error instanceof VoiceMLError;
}

/**
 * Reports whether error says that the microphone could not be used.
 */
export function isMicrophoneError(error: VoiceMLError): boolean {
  return error.code === ErrorCode.MicrophonePermissionDenied || error.code === ErrorCode.MicrophoneAcquisitionFailed;
}

/**
 * Turns anything a transport or a browser threw into an error of the SDK,
 * leaving one that already is as it is.
 */
export function asVoiceMLError(error: unknown, fallbackCode: number = ErrorCode.UnknownError): VoiceMLError {
  if (isVoiceMLError(error)) {
    return error;
  }

  // Read by name: some browsers give an OverconstrainedError that is not a
  // DOMException. The browser's own words are on originalError.
  const name = typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';
  if (PERMISSION_DENIED.includes(name)) {
    return voiceMLError(ErrorCode.MicrophonePermissionDenied, undefined, error);
  }
  if (ACQUISITION_FAILED.includes(name)) {
    return voiceMLError(ErrorCode.MicrophoneAcquisitionFailed, undefined, error);
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;

  return voiceMLError(fallbackCode, message, error);
}

/**
 * Maps the failure of the initial microphone acquisition itself, the way
 * 's SDK maps it: a permission denial — by name, or by the legacy
 * code 31208 an older SDK's error carries — to 31401, and every other
 * rejection to 31402, with the browser's error kept as the originalError.
 * Only the acquisition goes through it: a failure of the offer, the
 * connection, the playback or a device switch keeps its own mapping.
 */
export function asCaptureError(error: unknown): VoiceMLError {
  if (isVoiceMLError(error)) {
    return error;
  }

  // Read by name and by the legacy code: some browsers give errors that
  // are not DOMExceptions, and 's SDK counts a code of 31208 as a
  // permission denial whichever name carries it.
  const record =
    typeof error === 'object' && error !== null ? (error as { name?: unknown; code?: unknown }) : {};
  const name = typeof record.name === 'string' ? record.name : '';
  if (record.code === 31208 || PERMISSION_DENIED.includes(name)) {
    return voiceMLError(ErrorCode.MicrophonePermissionDenied, undefined, error);
  }
  return voiceMLError(ErrorCode.MicrophoneAcquisitionFailed, undefined, error);
}
