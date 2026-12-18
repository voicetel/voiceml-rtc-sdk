import { describe, expect, it } from 'vitest';
import {
  asVoiceMLError,
  ErrorCode,
  InvalidArgumentError,
  InvalidStateError,
  NotSupportedError,
  isVoiceMLError,
  VoiceMLError,
  voiceMLError,
} from '../src/errors';

// The name  gives each code, so that a handler matching on a name
// matches here as it does there.
const TWILIO_NAMES: Record<number, string> = {
  20101: 'AccessTokenInvalid',
  20104: 'AccessTokenExpired',
  20151: 'AuthenticationFailed',
  31000: 'UnknownError',
  31001: 'ApplicationNotFoundError',
  31002: 'ConnectionDeclinedError',
  31003: 'ConnectionTimeoutError',
  31005: 'ConnectionError',
  31008: 'CallCancelledError',
  31009: 'TransportError',
  31100: 'MalformedRequestError',
  31101: 'MissingParameterArrayError',
  31102: 'AuthorizationTokenMissingError',
  31103: 'MaxParameterLengthExceededError',
  31104: 'InvalidBridgeTokenError',
  31105: 'InvalidClientNameError',
  31107: 'ReconnectParameterInvalidError',
  31201: 'AuthorizationError',
  31202: 'AccessTokenSignatureValidationFailed',
  31203: 'NoValidAccountError',
  31204: 'InvalidJWTTokenError',
  31205: 'JWTTokenExpiredError',
  31206: 'RateExceededError',
  31207: 'JWTTokenExpirationTooLongError',
  31209: 'ReconnectAttemptError',
  31210: 'CallMessageEventTypeInvalidError',
  31212: 'PayloadSizeExceededError',
  31400: 'BadRequest',
  31401: 'PermissionDeniedError',
  31402: 'AcquisitionFailedError',
  31404: 'NotFound',
  31480: 'TemporarilyUnavailable',
  31486: 'BusyHere',
  31603: 'Decline',
  53000: 'ConnectionError',
  53001: 'ConnectionDisconnected',
  53400: 'ClientLocalDescFailed',
  53402: 'ClientRemoteDescFailed',
  53405: 'ConnectionError',
};

const CODES = Object.values(ErrorCode);

describe('the error codes', () => {
  it('are the codes of the Voice SDK, each once', () => {
    expect([...CODES].sort((a, b) => a - b)).toEqual(Object.keys(TWILIO_NAMES).map(Number).sort((a, b) => a - b));
    expect(new Set(CODES).size).toBe(CODES.length);
  });
});

describe('VoiceMLError', () => {
  it.each(CODES)('describes code %i as  does', (code) => {
    const error = voiceMLError(code);

    expect(error).toBeInstanceOf(VoiceMLError);
    expect(error.code).toBe(code);
    expect(error.name).toBe(TWILIO_NAMES[code]);
    expect(error.description).not.toBe('');
    expect(error.explanation).not.toBe('');
    expect(Array.isArray(error.causes)).toBe(true);
    expect(Array.isArray(error.solutions)).toBe(true);
    if (code === 20101 || code === 20104) {
      expect(error.solutions).toEqual([]);
    } else {
      expect(error.solutions.length).toBeGreaterThan(0);
    }
  });

  it('carries the code in its message, with the explanation when it is given nothing else', () => {
    const error = voiceMLError(31205);

    expect(error.message).toBe(`JWTTokenExpiredError (31205): ${error.explanation}`);
    expect(error.description).toBe('The access token has expired.');
  });

  it('carries a message of its own in place of the explanation', () => {
    const error = voiceMLError(31000, 'something specific');

    expect(error.message).toBe('UnknownError (31000): something specific');
    expect(error.explanation).not.toBe('something specific');
  });

  it('is an Error, with a stack, and survives JSON as its fields', () => {
    const error = voiceMLError(31201, 'refused', { raw: true });

    expect(error).toBeInstanceOf(Error);
    expect(typeof error.stack).toBe('string');
    expect(error.originalError).toEqual({ raw: true });
    expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty('stack');
  });

  it('has no originalError when it was given none', () => {
    expect(Object.hasOwn(voiceMLError(31001), 'originalError')).toBe(false);
  });

  it('keeps a message that is empty for the explanation', () => {
    expect(voiceMLError(31001, '').message).toBe(voiceMLError(31001).message);
  });

  it('reports a code it does not know as the general error, keeping the message', () => {
    const error = voiceMLError(31337, 'a fault the SDK has not seen');

    expect(error.code).toBe(31000);
    expect(error.name).toBe('UnknownError');
    expect(error.message).toBe('UnknownError (31000): a fault the SDK has not seen');
  });
});

describe.each([
  ['InvalidStateError', InvalidStateError],
  ['InvalidArgumentError', InvalidArgumentError],
  ['NotSupportedError', NotSupportedError],
] as const)('%s', (name, Misuse) => {
  it('is a plain error, as in \'s SDK: its name, its message as it is, and no code', () => {
    const error = new Misuse('what was wrong');

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(VoiceMLError);
    expect(isVoiceMLError(error)).toBe(false);
    expect(error.name).toBe(name);
    expect(error.message).toBe('what was wrong');
    expect(String(error)).toBe(`${name}: what was wrong`);
    expect('code' in error).toBe(false);
  });
});

describe('isVoiceMLError', () => {
  it('tells an error of the SDK from everything else', () => {
    expect(isVoiceMLError(voiceMLError(31002))).toBe(true);
    expect(isVoiceMLError(new Error('not one'))).toBe(false);
    expect(isVoiceMLError('a string')).toBe(false);
    expect(isVoiceMLError(null)).toBe(false);
    expect(isVoiceMLError(undefined)).toBe(false);
  });
});

describe('asVoiceMLError', () => {
  it('leaves an error of the SDK as it is', () => {
    const error = voiceMLError(31203);

    expect(asVoiceMLError(error)).toBe(error);
  });

  it.each([
    new DOMException('Requested device not found', 'NotFoundError'),
    new DOMException('Could not start audio source', 'NotReadableError'),
    // What some browsers give: no DOMException, and not even an Error.
    { name: 'OverconstrainedError', constraint: 'deviceId', message: '' },
  ])('makes a microphone that could not be opened the error for that: $name', (given) => {
    const error = asVoiceMLError(given);

    expect(error.code).toBe(31402);
    expect(error.name).toBe('AcquisitionFailedError');
    expect(error.originalError).toBe(given);
  });

  it('does not take an error of the peer connection for one of the microphone', () => {
    expect(asVoiceMLError(new DOMException('bad sdp', 'InvalidAccessError'), 53405).code).toBe(53405);
  });

  it('makes a refused microphone the error for a refused microphone', () => {
    const error = asVoiceMLError(new DOMException('The request is not allowed', 'NotAllowedError'));

    expect(error.code).toBe(31401);
    expect(error.name).toBe('PermissionDeniedError');
    expect(error.originalError).toBeInstanceOf(DOMException);
  });

  it('makes any other exception the general error, carrying its message and itself', () => {
    const thrown = new TypeError('the transport is gone');
    const error = asVoiceMLError(thrown, ErrorCode.TransportError);

    expect(error.code).toBe(31009);
    expect(error.message).toBe('TransportError (31009): the transport is gone');
    expect(error.originalError).toBe(thrown);
  });

  it('makes a string, or nothing, the general error', () => {
    expect(asVoiceMLError('the connection closed').message).toBe('UnknownError (31000): the connection closed');
    const bare = asVoiceMLError(undefined);

    expect(bare.message).toBe(`UnknownError (31000): ${bare.explanation}`);
    expect(bare.originalError).toBeUndefined();
  });
});
