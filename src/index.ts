// The public surface of the VoiceML RTC SDK.
//
// Device and Call are what an application holds. Everything else here is
// a type they use, an error they raise, or the seam a transport meets.

export { Call } from './call.js';
export type { CallCancel, CallEvents } from './call.js';
export { Device } from './device.js';
export type { ConnectOptions, DeviceEvents, DeviceOptions, UpdateDeviceOptions } from './device.js';
export { PreflightTest } from './preflight.js';
export type {
  PreflightEvents,
  PreflightNetworkTiming,
  PreflightReport,
  PreflightSample,
  PreflightSpan,
  PreflightTestOptions,
  PreflightTiming,
  PreflightWarning,
} from './preflight.js';
export { PreflightCallQuality, PreflightTestStatus } from './preflight.js';
export { Emitter } from './emitter.js';
export type { EventMap } from './emitter.js';
// Custom transports use the conversion helpers to report failures in the
// public error shape.
export {
  asVoiceMLError,
  ErrorCode,
  InvalidArgumentError,
  InvalidStateError,
  isVoiceMLError,
  NotSupportedError,
  VoiceMLError,
  voiceMLError,
} from './errors.js';
export type { ErrorCodeMap, ErrorDefinition, KnownErrorCode } from './errors.js';
export type { AudioHelper, AudioHelperEvents, AudioProcessor } from './media/audio-helper.js';
export type {
  AudioCapabilities,
  AudioCapabilityOverrides,
  HardwareControlCapabilities,
  SupportState,
} from './media/capabilities.js';
export type {
  AudioDeviceInventory,
  AudioDeviceLabel,
  AudioDiagnosticsOptions,
  AudioDiagnosticsReport,
  AudioTestStatus,
  MicrophoneLevels,
  MicrophonePermissionReport,
  MicrophonePermissionResult,
  MicrophonePermissionState,
  MicrophoneRecovery,
  MicrophoneRecoveryReason,
  MicrophoneTestOptions,
  MicrophoneTestResult,
  OutputTestOptions,
  OutputTestResult,
} from './media/diagnostics.js';
export type {
  HardwareControlAction,
  HardwareControlHandlers,
  HardwareControlRegistration,
  HardwareControls,
} from './media/hardware.js';
export type {
  MeetingCapabilities,
  MeetingCapability,
  MeetingMedia,
  MeetingMediaEvents,
  MeetingMediaStatus,
  MeetingResult,
  MeetingResultStatus,
} from './media/meeting.js';
export type { TextMedia, TextReceiptStatus } from './messaging/cpim.js';
export type {
  Messages,
  MessagesEvents,
  SendTextOptions,
  SentTextMessage,
  TextMessage,
  TextMessageHandler,
  TextReceipt,
} from './messaging/messages.js';
export type { Blf, BlfEvents } from './blf/index.js';
export type { Voicemail, VoicemailEvents } from './voicemail/index.js';
export type { Presence, PresenceEvents } from './presence/index.js';
export type {
  BlfLine,
  BlfLineState,
  PresenceCapabilities,
  PresenceEntry,
  PresencePublished,
  PresenceStatus,
  SubscriptionCapability,
  SubscriptionResult,
  SubscriptionState,
  VoicemailState,
} from './types.js';
export type { OutputDeviceCollection } from './media/output-devices.js';
export type { SoundName, SoundUrls } from './media/sounds.js';
export { parseLogLevel } from './logger.js';
export { Logger } from './logger.js';
export type { LogLevel, LogLevelName, LogLevelNumber } from './logger.js';
export type {
  CallControlCapability,
  CallControlName,
  CallControlResult,
  CallControlSuccess,
  CallControlUnsupported,
  DeviceCallCapabilities,
} from './multicall.js';
export type {
  PushAdapter,
  PushCallEndedNotification,
  PushIncomingCallNotification,
  PushNotification,
  PushProvider,
  PushRegistration,
  PushUnsubscribe,
} from './push/types.js';
export { resolveTokenCredentials } from './sip/auth.js';
export type { CredentialsResolver, SipCredentials } from './sip/auth.js';
export { DEFAULT_CODEC_PREFERENCES } from './sip/codecs.js';
export { DEFAULT_ICE_SERVERS, SipTransport } from './sip/sip-transport.js';
export type { SipTransportOptions } from './sip/sip-transport.js';
export { decodeToken } from './token.js';
export type { TokenClaims } from './token.js';
export type {
  Transport,
  TransportCall,
  TransportCallEnd,
  TransportCallEvents,
  TransportCapabilities,
  TransportEventPackage,
  TransportEvents,
  TransportPublishRequest,
  TransportPublication,
  TransportSubscribeRequest,
  TransportSubscription,
  TransportSubscriptionHandlers,
  TransportSubscriptions,
  TransportText,
  TransportTexting,
} from './transport.js';
export { CallDirection, CallStatus, DeviceState } from './types.js';
export type { AcceptOptions, CallerInfo, CallMessage, CallSample, Codec, FeedbackIssue, FeedbackScore, RejectOptions, RejectStatusCode, WarningData } from './types.js';
export { VERSION } from './version.js';

export { Meeting, MeetingSession } from './meeting/session.js';
export { MeetingError, MeetingState } from './meeting/types.js';
export type {
  MeetingActionResult,
  MeetingAddressFamily,
  MeetingBudgetMode,
  MeetingCandidateCount,
  MeetingChatMessage,
  MeetingChatRequest,
  MeetingClientCapabilities,
  MeetingClientInfo,
  MeetingConnectOptions,
  MeetingDeviceInfo,
  MeetingErrorCode,
  MeetingFeatureCapability,
  MeetingHand,
  MeetingLayer,
  MeetingLobbyEntry,
  MeetingLocalPatch,
  MeetingLocalSnapshot,
  MeetingLocalTrack,
  MeetingMediaDiagnostics,
  MeetingMediaFailure,
  MeetingMediaSide,
  MeetingMutedEvent,
  MeetingNotice,
  MeetingParticipantsView,
  MeetingParticipant,
  MeetingParticipantState,
  MeetingPolicy,
  MeetingPreview,
  MeetingReaction,
  MeetingRecorder,
  MeetingRecorderEvents,
  MeetingRecorderState,
  MeetingRecordingState,
  MeetingRemoteTrack,
  MeetingRole,
  MeetingSessionCapabilities,
  MeetingSessionEvents,
  MeetingSource,
  MeetingSnapshot,
  MeetingTrack,
  MeetingTrackEvent,
  MeetingVideoEncoding,
} from './meeting/types.js';
