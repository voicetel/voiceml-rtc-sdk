// The public types of meetings: the signaling contract voiceml-meeting/v1
// (specification uc-pbx/meetings-byo-spec.md, sections 5 and 10), the
// room model, the session events and the results of media controls.

/** The states a meeting session passes through. */
export const MeetingState = {
  Idle: 'idle',
  Connecting: 'connecting',
  Connected: 'connected',
  Reconnecting: 'reconnecting',
  Closed: 'closed',
} as const;

export type MeetingState = (typeof MeetingState)[keyof typeof MeetingState];

/** A participant's role in the room. */
export type MeetingRole = 'host' | 'member' | 'guest' | 'phone';

/** Where a published track came from. */
export type MeetingSource = 'mic' | 'camera' | 'screen' | 'screenAudio';

/** The simulcast layer of a camera or screen track. */
export type MeetingLayer = 'high' | 'low';

/** The budget mode the server applies to the room. */
export type MeetingBudgetMode = 'normal' | 'audio_only' | 'blocked';

/** The stable error codes of the signaling contract. */
export type MeetingErrorCode =
  | 'unauthorized'
  | 'removed'
  | 'ended'
  | 'room_full'
  | 'locked'
  | 'budget_audio_only'
  | 'budget_blocked'
  | 'not_allowed'
  | 'not_configured'
  | 'conflict'
  | 'rate_limited'
  | 'unavailable';

const ERROR_CODES: readonly MeetingErrorCode[] = [
  'unauthorized',
  'removed',
  'ended',
  'room_full',
  'locked',
  'budget_audio_only',
  'budget_blocked',
  'not_allowed',
  'not_configured',
  'conflict',
  'rate_limited',
  'unavailable',
];

/** Whether value is one of the contract's stable error codes. */
export function isMeetingErrorCode(value: unknown): value is MeetingErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** Which of the session's two media connections is meant. */
export type MeetingMediaSide = 'publish' | 'receive';

/** The address family of an ICE candidate, without exposing the address itself. */
export type MeetingAddressFamily = 'ipv4' | 'ipv6' | 'unknown';

/** The number of ICE candidates sharing a type, protocol and address family. */
export interface MeetingCandidateCount {
  type: string;
  protocol: string;
  addressFamily: MeetingAddressFamily;
  count: number;
}

/** What was observed about a failed meeting media connection, without addresses or credentials. */
export interface MeetingMediaDiagnostics {
  everConnected: boolean;
  connectionState: string;
  iceConnectionState: string;
  /** Milliseconds since the connection's latest negotiation, or null when none was sent. */
  negotiationAgeMs: number | null;
  localCandidates: MeetingCandidateCount[];
  remoteCandidates: MeetingCandidateCount[];
  /** Whether any candidate pair was tried. */
  pairTried: boolean;
}

/** Diagnostics carried by the error of a failed meeting media connection. */
export interface MeetingMediaFailure extends MeetingMediaDiagnostics {
  side: MeetingMediaSide;
}

/** Options for constructing a MeetingError. */
export interface MeetingErrorOptions {
  cause?: unknown;
  /** Present only when a meeting media connection failed. */
  media?: MeetingMediaFailure;
}

/** An error from the meeting service or its signaling client. */
export class MeetingError extends Error {
  readonly code: MeetingErrorCode;
  readonly status: number | undefined;
  /** Details of a meeting media failure; undefined for every other error, including a closed event socket. */
  readonly media: MeetingMediaFailure | undefined;

  constructor(code: MeetingErrorCode, message: string, status?: number, options?: MeetingErrorOptions) {
    super(message, options);
    this.name = 'MeetingError';
    this.code = code;
    this.status = status;
    this.media = options?.media;
  }
}

/** The signaling protocol version the SDK speaks. */
export const MEETING_PROTOCOL = 'voiceml-meeting/v1' as const;

export interface MeetingClientInfo {
  name: string;
  version: string;
}

export interface MeetingClientCapabilities {
  audio: boolean;
  video: boolean;
  screenShare: boolean;
  recorder: boolean;
}

/** One ICE server handed to the browser's peer connections. */
export interface MeetingIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** One video encoding of the server policy. */
export interface MeetingVideoEncoding {
  rid: string;
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
}

/** The limits and budget mode the server gives the client to apply. */
export interface MeetingPolicy {
  camera: {
    high: MeetingVideoEncoding;
    low: MeetingVideoEncoding;
  };
  screen: MeetingVideoEncoding;
  microphone: {
    codec: string;
    maxBitrate: number;
    dtx: boolean;
  };
  maxHighLayers: {
    camera: number;
    screen: number;
  };
  budgetMode: MeetingBudgetMode;
}

/** The mutable-by-the-server state of one participant. */
export interface MeetingParticipantState {
  micMuted: boolean;
  cameraOff: boolean;
  hand: boolean;
  speaking: boolean;
}

export interface MeetingParticipant {
  id: string;
  displayName: string;
  role: MeetingRole;
  state: MeetingParticipantState;
}

/** A participant update event's payload; omitted fields keep their value. */
export interface MeetingParticipantUpdate {
  id: string;
  displayName?: string;
  role?: MeetingRole;
  state?: Partial<MeetingParticipantState>;
}

export interface MeetingTrack {
  id: string;
  participantId: string;
  source: MeetingSource;
  mid?: string;
  layer?: MeetingLayer;
  muted?: boolean;
}

/** A remote track received through the subscriber, ready for the application to render. */
export interface MeetingRemoteTrack {
  readonly trackId: string;
  readonly participantId: string;
  readonly source: MeetingSource;
  readonly kind: 'audio' | 'video';
  readonly track: MediaStreamTrack;
  readonly stream: MediaStream;
  readonly layer?: MeetingLayer;
}

/** A track this participant publishes, for a self view for example. */
export interface MeetingLocalTrack {
  readonly source: MeetingSource;
  readonly kind: 'audio' | 'video';
  readonly track: MediaStreamTrack;
  /** A stream of this track alone, ready for `srcObject`; mute the element that shows it. */
  readonly stream: MediaStream;
}

/** One person waiting in the lobby, as hosts see them. */
export interface MeetingLobbyEntry {
  id: string;
  displayName: string;
  kind: 'guest' | 'phone';
}

/** A notice for the room interface to show. */
export interface MeetingNotice {
  code: string;
  message: string;
}

/** One media device a meeting preview or the session can use. */
export interface MeetingDeviceInfo {
  deviceId: string;
  kind: 'audioinput' | 'videoinput' | 'audiooutput';
  label: string;
}

/** Pre-join microphone and camera capture that a session can adopt. */
export interface MeetingPreview {
  readonly microphone: MediaStreamTrack | null;
  readonly camera: MediaStreamTrack | null;
  readonly stream: MediaStream;
  startMicrophone(deviceId?: string): Promise<MeetingActionResult>;
  startCamera(deviceId?: string): Promise<MeetingActionResult>;
  stopMicrophone(): void;
  stopCamera(): void;
  stop(): void;
  on(event: 'level', listener: (level: number) => void): this;
  on(event: 'devices', listener: (devices: readonly MeetingDeviceInfo[]) => void): this;
  off(event: 'level' | 'devices', listener: (...args: never[]) => void): this;
}

/** The full room state sent in the session response and in snapshot events. */
export interface MeetingSnapshot {
  roomId?: string;
  code?: string;
  participants: MeetingParticipant[];
  tracks: MeetingTrack[];
  activeSpeakerId?: string | null;
  recording?: boolean;
  budgetMode?: MeetingBudgetMode;
  locked?: boolean;
  chatDisabled?: boolean;
  seq?: number;
}

/**
 * A read-only view of the room: participants keyed by id, tracks keyed by id,
 * and each participant's tracks keyed by source.
 */
export interface MeetingParticipantsView {
  readonly byId: Readonly<Record<string, MeetingParticipant>>;
  readonly byTrack: Readonly<Record<string, MeetingTrack>>;
  readonly bySource: Readonly<Record<string, Readonly<Partial<Record<MeetingSource, MeetingTrack>>>>>;
  readonly activeSpeakerId: string | null;
  readonly recording: boolean;
  readonly budgetMode: MeetingBudgetMode;
  readonly locked: boolean;
  readonly chatDisabled: boolean;
}

/** The local participant as the session sees it. */
export interface MeetingLocalSnapshot {
  readonly participantId: string;
  readonly role: MeetingRole;
  readonly displayName: string;
  readonly micMuted: boolean;
  readonly cameraOff: boolean;
  readonly hand: boolean;
  readonly sharingScreen: boolean;
}

/** The room model changes the publisher reports for the local participant. */
export interface MeetingLocalPatch {
  micMuted?: boolean;
  cameraOff?: boolean;
  hand?: boolean;
  sharingScreen?: boolean;
}

/** One feature capability of the browser. */
export interface MeetingFeatureCapability {
  supported: boolean;
  reason?: string;
}

/** What this browser can do for a meeting. */
export interface MeetingSessionCapabilities {
  audio: MeetingFeatureCapability;
  video: MeetingFeatureCapability;
  screenShare: MeetingFeatureCapability;
  recorder: MeetingFeatureCapability;
}

/** The options of `Meeting.connect()`. */
export interface MeetingConnectOptions {
  /** Base URL of the dashboard serving `/meet/v1`. */
  url: string;
  /** The opaque participant token issued by the join page. */
  token: string;
  /** Whether to acquire the microphone on connect (a later publishing task applies it). */
  audio?: boolean;
  /** Whether to acquire the camera on connect (a later publishing task applies it). */
  video?: boolean;
  /** Whether the session plays remote audio itself (default true). */
  playAudio?: boolean;
  /** Pre-join capture the session adopts and publishes after it opens. */
  preview?: MeetingPreview;
  /** Overrides for tests and non-browser hosts. */
  fetch?: typeof fetch;
  webSocket?: typeof WebSocket;
}

export interface MeetingSessionRequest {
  protocol: typeof MEETING_PROTOCOL;
  client: MeetingClientInfo;
  capabilities: MeetingClientCapabilities;
}

export interface MeetingSessionResponse {
  participantId: string;
  role: MeetingRole;
  iceServers: MeetingIceServer[];
  policy: MeetingPolicy;
  snapshot: MeetingSnapshot;
  eventsUrl: string;
  heartbeatSeconds: number;
}

export interface MeetingTrackDescriptor {
  mid: string;
  source: MeetingSource;
}

export interface MeetingPublishRequest {
  sdp: string;
  tracks: MeetingTrackDescriptor[];
}

export interface MeetingPublishResponse {
  sdp: string;
  tracks: Array<{ mid: string; trackId: string }>;
}

export interface MeetingUnpublishRequest {
  sdp: string;
  mids: string[];
}

export interface MeetingUnpublishResponse {
  sdp: string;
}

export interface MeetingSubscribeTrackRequest {
  trackId: string;
  layer?: MeetingLayer;
}

export interface MeetingSubscribeRequest {
  tracks: MeetingSubscribeTrackRequest[];
}

export interface MeetingSubscribeResponse {
  sdp: string;
  tracks: Array<{ trackId: string; mid: string }>;
}

export interface MeetingAnswerRequest {
  sdp: string;
}

export interface MeetingLayersRequest {
  tracks: Array<{ mid: string; layer: MeetingLayer }>;
}

export interface MeetingUnsubscribeRequest {
  mids: string[];
}

export interface MeetingUnsubscribeResponse {
  sdp?: string;
}

export interface MeetingStateRequest {
  micMuted?: boolean;
  cameraOff?: boolean;
  hand?: boolean;
  speaking?: boolean;
}

export interface MeetingUsageRequest {
  bytesReceived: number;
  seconds: number;
}

export interface MeetingChatRequest {
  id: string;
  text: string;
}

export interface MeetingReactionRequest {
  emoji: string;
}

/** One event on the meeting's event socket, after sequence validation. */
export type MeetingServerEvent =
  | { seq: number; type: 'snapshot'; data: MeetingSnapshot }
  | { seq: number; type: 'participant.joined' | 'participant.updated'; data: MeetingParticipantUpdate }
  | { seq: number; type: 'participant.left'; data: { id: string } }
  | { seq: number; type: 'track.published'; data: MeetingTrack }
  | { seq: number; type: 'track.unpublished'; data: MeetingTrack }
  | { seq: number; type: 'speaker'; data: { participantId: string | null } }
  | { seq: number; type: 'chat'; data: MeetingChatMessage }
  | { seq: number; type: 'reaction'; data: MeetingReaction }
  | { seq: number; type: 'hand'; data: MeetingHand }
  | { seq: number; type: 'recording'; data: MeetingRecordingState }
  | { seq: number; type: 'mode'; data: { mode: MeetingBudgetMode } }
  | { seq: number; type: 'muted'; data: MeetingMutedEvent }
  | { seq: number; type: 'removed'; data: { reason?: string } }
  | { seq: number; type: 'ended'; data: { reason?: string } }
  | { seq: number; type: 'notice'; data: MeetingNotice }
  | { seq: number; type: 'lobby'; data: { waiting: MeetingLobbyEntry[] } };

export interface MeetingTrackEvent {
  action: 'published' | 'unpublished';
  track: MeetingTrack;
}

export interface MeetingChatMessage {
  id: string;
  participantId: string;
  text: string;
}

export interface MeetingReaction {
  participantId: string;
  emoji: string;
}

export interface MeetingHand {
  participantId: string;
  raised: boolean;
}

export interface MeetingRecordingState {
  active: boolean;
  recordingId?: string;
  participantId?: string;
}

export interface MeetingMutedEvent {
  participantId: string;
  mic?: boolean;
  camera?: boolean;
  screen?: boolean;
}

/** The events a `MeetingSession` raises. */
export interface MeetingSessionEvents {
  state: (state: MeetingState, previous: MeetingState) => void;
  participants: (snapshot: MeetingParticipantsView) => void;
  track: (event: MeetingTrackEvent) => void;
  speaker: (participantId: string | null) => void;
  chat: (message: MeetingChatMessage) => void;
  reaction: (reaction: MeetingReaction) => void;
  hand: (hand: MeetingHand) => void;
  recording: (recording: MeetingRecordingState) => void;
  mode: (mode: MeetingBudgetMode) => void;
  muted: (event: MeetingMutedEvent) => void;
  removed: (reason?: string) => void;
  ended: (reason?: string) => void;
  /** What this participant publishes changed: a track started, ended or was replaced. */
  localTracks: (tracks: readonly MeetingLocalTrack[]) => void;
  trackSubscribed: (track: MeetingRemoteTrack) => void;
  trackUnsubscribed: (track: MeetingRemoteTrack) => void;
  lobby: (waiting: readonly MeetingLobbyEntry[]) => void;
  notice: (notice: MeetingNotice) => void;
  error: (error: MeetingError) => void;
}

/** The result of a media or device control. */
export interface MeetingActionResult {
  status: 'ok' | 'unsupported' | 'denied' | 'failed';
  reason?: string;
  originalError?: unknown;
}

/** The state of an in-browser meeting recorder. */
export type MeetingRecorderState = 'idle' | 'recording' | 'stopped' | 'unsupported';

export interface MeetingRecorderEvents {
  data: (part: Blob) => void;
  state: (state: MeetingRecorderState) => void;
}

export interface MeetingRecorder {
  readonly state: MeetingRecorderState;
  readonly mimeType: string;
  readonly unsupportedReason?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  on<K extends keyof MeetingRecorderEvents>(event: K, listener: MeetingRecorderEvents[K]): this;
  off<K extends keyof MeetingRecorderEvents>(event: K, listener: MeetingRecorderEvents[K]): this;
  once<K extends keyof MeetingRecorderEvents>(event: K, listener: MeetingRecorderEvents[K]): this;
}
