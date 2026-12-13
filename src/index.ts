// The public surface of the VoiceML RTC SDK.
//
// Device and Call are what an application holds. Everything else here is
// a type they use, an error they raise, or the seam a transport meets.

export { Call } from './call.js';
export type { CallEvents } from './call.js';
export { Device } from './device.js';
export type { ConnectOptions, DeviceEvents, DeviceOptions, UpdateDeviceOptions } from './device.js';
export { Emitter } from './emitter.js';
export type { EventMap } from './emitter.js';
export {
  asVoiceMLError,
  ErrorCode,
  InvalidArgumentError,
  InvalidStateError,
  isVoiceMLError,
  VoiceMLError,
  voiceMLError,
} from './errors.js';
export type { ErrorDefinition, KnownErrorCode } from './errors.js';
export { parseLogLevel } from './logger.js';
export type { LogLevel, LogLevelName, LogLevelNumber } from './logger.js';
export {
  installTokenAuthentication,
  mapSipResponseError,
  resolveTokenCredentials,
  TokenDigestAuthentication,
} from './sip/auth.js';
export type { CredentialsResolver, SipCredentials } from './sip/auth.js';
export { createCodecModifier, DEFAULT_CODEC_PREFERENCES } from './sip/codecs.js';
export { encodeParamHeaders, extractCustomParameters, SipTransportCall } from './sip/sip-call.js';
export type { SipCallMediaConfig } from './sip/sip-call.js';
export { DEFAULT_ICE_SERVERS, SipTransport } from './sip/sip-transport.js';
export type { SipTransportOptions } from './sip/sip-transport.js';
export { decodeToken } from './token.js';
export type { TokenClaims } from './token.js';
export type {
  Transport,
  TransportCall,
  TransportCallEnd,
  TransportCallEvents,
  TransportEvents,
} from './transport.js';
export { CallDirection, CallStatus, DeviceState } from './types.js';
export type { CallerInfo, CallMessage, CallSample, Codec, WarningData } from './types.js';
export { VERSION } from './version.js';
