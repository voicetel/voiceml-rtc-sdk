// Imports the package through its public entry and exercises every exported
// class, helper, constant and type, so the surface cannot drift unnoticed.
// Also pins the closed event set at compile time: misspelt event names and
// mismatched listener signatures fail typecheck.

import { describe, expect, it } from 'vitest';
import * as publicApi from '../src/index.js';
import {
  asVoiceMLError,
  Call,
  CallDirection,
  CallStatus,
  decodeToken,
  Device,
  DeviceState,
  Emitter,
  ErrorCode,
  InvalidArgumentError,
  InvalidStateError,
  isVoiceMLError,
  Meeting,
  MeetingError,
  MeetingState,
  NotSupportedError,
  parseLogLevel,
  VERSION,
  VoiceMLError,
  voiceMLError,
} from '../src/index.js';
import type {
  AudioHelper,
  CallControlCapability,
  CallControlName,
  CallControlResult,
  CallControlSuccess,
  CallControlUnsupported,
  CallerInfo,
  CallEvents,
  CallMessage,
  CallSample,
  Codec,
  ConnectOptions,
  DeviceCallCapabilities,
  DeviceEvents,
  DeviceOptions,
  ErrorCodeMap,
  ErrorDefinition,
  EventMap,
  KnownErrorCode,
  Logger,
  LogLevel,
  LogLevelName,
  LogLevelNumber,
  MeetingActionResult,
  MeetingBudgetMode,
  MeetingCapabilities,
  MeetingCapability,
  MeetingChatMessage,
  MeetingConnectOptions,
  MeetingErrorCode,
  MeetingHand,
  MeetingLayer,
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingPolicy,
  MeetingReaction,
  MeetingRecorder,
  MeetingRecordingState,
  MeetingRole,
  MeetingSession,
  MeetingSessionCapabilities,
  MeetingSessionEvents,
  MeetingSnapshot,
  MeetingSource,
  MeetingTrack,
  MeetingTrackEvent,
  MeetingMedia,
  MeetingMediaEvents,
  MeetingMediaStatus,
  MeetingResult,
  MeetingResultStatus,
  OutputDeviceCollection,
  PushAdapter,
  TokenClaims,
  Transport,
  TransportCall,
  TransportCallEnd,
  TransportCallEvents,
  TransportCapabilities,
  TransportEvents,
  UpdateDeviceOptions,
  WarningData,
} from '../src/index.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

describe('the public API surface', () => {
  it('exports only the supported runtime surface', () => {
    expect(Object.keys(publicApi).sort()).toEqual(
      [
        'asVoiceMLError',
        'Call',
        'CallDirection',
        'CallStatus',
        'DEFAULT_CODEC_PREFERENCES',
        'DEFAULT_ICE_SERVERS',
        'decodeToken',
        'Device',
        'DeviceState',
        'Emitter',
        'ErrorCode',
        'InvalidArgumentError',
        'InvalidStateError',
        'isVoiceMLError',
        'Logger',
        'Meeting',
        'MeetingError',
        'MeetingSession',
        'MeetingState',
        'NotSupportedError',
        'parseLogLevel',
        'PreflightCallQuality',
        'PreflightTest',
        'PreflightTestStatus',
        'resolveTokenCredentials',
        'SipTransport',
        'VERSION',
        'VoiceMLError',
        'voiceMLError',
      ].sort(),
    );
  });

  it('exports the version, state constants and error codes', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/);
    expect(Device.version).toBe(VERSION);
    expect(Device.packageName).toBe('@voicetel.com/voiceml-rtc');
    expect(typeof Device.isSupported).toBe('boolean');
    expect(Device.State).toBe(DeviceState);
    expect(Call.State).toBe(CallStatus);
    expect(Call.CallDirection).toBe(CallDirection);

    const code: KnownErrorCode = ErrorCode.AccessTokenExpired;
    const err = voiceMLError(code);
    expect(err).toBeInstanceOf(VoiceMLError);
    expect(isVoiceMLError(err)).toBe(true);
    expect(asVoiceMLError(new Error('boom'))).toBeInstanceOf(VoiceMLError);
    expect(new InvalidArgumentError('bad').name).toBe('InvalidArgumentError');
    expect(new InvalidStateError('wrong').name).toBe('InvalidStateError');
    expect(new NotSupportedError('cannot').name).toBe('NotSupportedError');

    expect(Meeting.State).toBe(MeetingState);
    const meetingError = new MeetingError('unavailable', 'offline', 503);
    expect(meetingError.code).toBe('unavailable');
    expect(meetingError.status).toBe(503);

    const level: LogLevel = 1;
    const name: LogLevelName = parseLogLevel(level);
    const num: LogLevelNumber = 1;
    expect(name).toBe('debug');
    expect(parseLogLevel(num)).toBe('debug');
  });

  it('runs a Device and Call through every public member', async () => {
    const token = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
    const claims: TokenClaims | null = decodeToken(token);
    expect(claims?.grants?.identity).toBe('alice');

    const transport = new FakeTransport();
    const options: DeviceOptions = {
      transport,
      allowIncomingWhileBusy: false,
      closeProtection: false,
      logLevel: 'silent',
      tokenRefreshMs: 10_000,
    };
    const device = new Device(token, options);

    const seen: string[] = [];
    const onRegistered: DeviceEvents['registered'] = () => {
      seen.push('registered');
    };
    device.on('registered', onRegistered);
    device.once('registering', () => {
      seen.push('registering');
    });
    device.prependListener('unregistered', () => {
      seen.push('unregistered');
    });
    device.prependOnceListener('destroyed', () => {
      seen.push('destroyed');
    });
    expect(device.eventNames()).toContain('registered');
    expect(device.listenerCount('registered')).toBe(1);
    expect(device.listeners('registered')).toHaveLength(1);
    expect(device.rawListeners('registered')).toHaveLength(1);
    expect(device.getMaxListeners()).toBeGreaterThan(0);
    device.setMaxListeners(20);
    expect(device.getMaxListeners()).toBe(20);
    device.addListener('error', () => undefined);
    device.removeListener('error', () => undefined);
    device.off('registered', onRegistered);
    device.on('registered', onRegistered);

    expect(device.state).toBe('unregistered');
    expect(device.token).toBe(token);
    expect(device.identity).toBeNull();
    expect(device.isBusy).toBe(false);
    expect(device.calls).toEqual([]);
    expect(device.activeCalls).toEqual([]);
    expect(device.heldCalls).toEqual([]);
    expect(device.waitingCalls).toEqual([]);
    expect(device.capabilities.multiCall.supported).toBe(false);
    expect(device.capabilities.swap.reason).toEqual(expect.any(String));
    expect(device.meeting.capabilities().video.status).toBe('unsupported');
    expect(device.meeting.availableCameras.size).toBe(0);
    expect(device.meeting.camera).toBeNull();

    await device.register();
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('alice');

    const updated: UpdateDeviceOptions = { allowIncomingWhileBusy: true, logLevel: 'error' };
    device.updateOptions(updated);
    device.updateToken(token);

    // Outgoing call
    const connectOptions: ConnectOptions = { params: { To: '+15550001111' } };
    const outgoing = await device.connect(connectOptions);
    expect(outgoing).toBeInstanceOf(Call);
    expect(outgoing.direction).toBe(CallDirection.Outgoing);
    expect(outgoing.status()).toBe(CallStatus.Connecting);
    expect(outgoing.parameters).toEqual({});
    expect(outgoing.customParameters.get('To')).toBe('+15550001111');
    expect(outgoing.codec).toBe('');
    expect(outgoing.callerInfo).toBeNull();
    expect(outgoing.getLocalStream()).toBeUndefined();
    expect(outgoing.getRemoteStream()).toBeUndefined();

    const onRinging: CallEvents['ringing'] = () => undefined;
    outgoing.on('ringing', onRinging);
    outgoing.off('ringing', onRinging);

    transport.calls[0].ring(false);
    expect(outgoing.status()).toBe(CallStatus.Ringing);
    transport.calls[0].answer();
    expect(outgoing.status()).toBe(CallStatus.Open);

    outgoing.mute(true);
    expect(outgoing.isMuted()).toBe(true);
    outgoing.mute(false);
    expect(outgoing.isMuted()).toBe(false);
    expect(outgoing.sendDigits('123#')).toBeUndefined();
    const message: CallMessage = {
      content: { hello: 'world' },
      contentType: 'application/json',
      messageType: 'user-defined-message',
    };
    const messageSid = outgoing.sendMessage(message);
    expect(messageSid).toBe(transport.calls[0].messages[0].voiceEventSid);

    // Incoming call while busy (enabled above)
    let incoming: Call | undefined;
    device.once('incoming', (call) => {
      incoming = call;
    });
    transport.deliver({ CallSid: 'CA11111111111111111111111111111111' });
    expect(incoming).toBeInstanceOf(Call);
    incoming!.ignore();
    expect(incoming!.status()).toBe(CallStatus.Closed);

    // Another incoming call: reject
    let rejected: Call | undefined;
    device.once('incoming', (call) => {
      rejected = call;
    });
    transport.deliver({ CallSid: 'CA22222222222222222222222222222222' });
    rejected!.reject();
    expect(rejected!.status()).toBe(CallStatus.Closed);

    // Another incoming call: accept, then end via disconnectAll
    let accepted: Call | undefined;
    device.once('incoming', (call) => {
      accepted = call;
    });
    transport.deliver({ CallSid: 'CA33333333333333333333333333333333' });
    accepted!.accept();
    device.disconnectAll();
    expect(outgoing.status()).toBe(CallStatus.Closed);
    expect(accepted!.status()).toBe(CallStatus.Closed);

    await device.unregister();
    expect(device.state).toBe('unregistered');
    device.destroy();
    expect(device.state).toBe('destroyed');
    expect(seen).toEqual(['registering', 'registered', 'unregistered', 'destroyed']);
  });

  it('exposes the typed Emitter directly', () => {
    interface SampleEvents extends EventMap {
      ping: (value: number) => void;
    }
    const emitter = new Emitter<SampleEvents>();
    let got = 0;
    emitter.on('ping', (value) => {
      got = value;
    });
    emitter.emit('ping', 7);
    emitter.removeAllListeners();
    expect(got).toBe(7);
  });
});

// Compile-time checks: never executed at runtime, always verified by `npm run typecheck`.
export function _compileTimeSurfaceChecks(
  device: Device,
  call: Call,
  transport: Transport,
  transportCall: TransportCall,
  def: ErrorDefinition,
  sample: CallSample,
  warning: WarningData,
  caller: CallerInfo,
  codec: Codec,
  end: TransportCallEnd,
  logger: Logger,
  errorCodeMap: ErrorCodeMap,
  pushAdapter: PushAdapter,
  collection: OutputDeviceCollection,
  _transportEvents: TransportEvents,
  _transportCallEvents: TransportCallEvents,
  session: MeetingSession,
): void {
  const audio: AudioHelper | null = device.audio;
  const speakers: OutputDeviceCollection | undefined = audio?.speakerDevices;
  audio?.on('inputVolume', (volume: number) => void volume);
  const meeting: MeetingMedia = device.meeting;
  const meetingStatus: MeetingMediaStatus = 'unsupported';
  const meetingCapability: MeetingCapability = meeting.capabilities().video;
  const meetingCapabilities: MeetingCapabilities = meeting.capabilities();
  const meetingResult: MeetingResult = { status: meetingStatus };
  const meetingResultStatus: MeetingResultStatus = meetingResult.status;
  meeting.on('deviceChange', (lost: MediaDeviceInfo[]) => void lost);
  const meetingStart: (target: Call) => Promise<MeetingResult> = meeting.startVideo.bind(meeting);
  const meetingHandoff: (target: Call) => Promise<MeetingResult> = meeting.handoff.bind(meeting);
  const meetingEvents: MeetingMediaEvents['deviceChange'] = (lost) => void lost;
  const capabilities: DeviceCallCapabilities = device.capabilities;
  const capability: CallControlCapability = capabilities.swap;
  const controlName: CallControlName = 'mediaHandoff';
  const ok: CallControlResult<Call> = { status: 'ok', value: call };
  const unsupported: CallControlResult = { status: 'unsupported', reason: 'not supported' };
  const success: CallControlSuccess<Call> | CallControlUnsupported = ok;
  const transportCapabilities: TransportCapabilities = transport.capabilities ?? {};
  const multiCall: () => Promise<CallControlResult<Call>> = device.connectAdditional.bind(device);
  const waiting: (target: Call) => Promise<CallControlResult<Call>> = device.answerWaiting.bind(device);
  const swap: (target: Call) => Promise<CallControlResult> = device.swapCall.bind(device);
  const mediaHandoff: (from: Call, to: Call) => Promise<CallControlResult> = device.handoffMedia.bind(device);
  const consult: (target: Call) => Promise<CallControlResult<Call>> = device.consult.bind(device);
  const cancelConsult: (consultation: Call) => Promise<CallControlResult> = device.cancelConsult.bind(device);
  const completeTransfer: (consultation: Call) => Promise<CallControlResult> = device.completeConsultTransfer.bind(device);
  const threeWay: (first: Call, second?: Call) => Promise<CallControlResult> = device.startThreeWay.bind(device);
  const handoff: (target: Call, other: Device) => Promise<CallControlResult<Call>> = device.handoffCall.bind(device);
  const active: Call[] = device.activeCalls;
  const held: Call[] = device.heldCalls;
  const waitingCalls: Call[] = device.waitingCalls;
  void [
    transport, transportCall, def, sample, warning, caller, codec, end, logger, errorCodeMap, pushAdapter,
    audio, speakers, collection, _transportEvents, _transportCallEvents, capabilities, capability, controlName,
    ok, unsupported, success, transportCapabilities, multiCall, waiting, swap, mediaHandoff, consult,
    cancelConsult, completeTransfer, threeWay, handoff, active, held, waitingCalls, meeting, meetingStatus,
    meetingCapability, meetingCapabilities, meetingResult, meetingResultStatus, meetingStart, meetingHandoff,
    meetingEvents,
  ];

  // @ts-expect-error misspelt Device event name must not compile
  device.on('notAnEvent', () => undefined);

  // @ts-expect-error Device registered event carries no arguments
  device.on('registered', (_unexpected: string) => undefined);

  // @ts-expect-error misspelt Call event name must not compile
  call.on('notAnEvent', () => undefined);

  const meetingOptions: MeetingConnectOptions = { url: 'https://dash.example', token: 't', audio: false, video: false };
  const meetingView: MeetingParticipantsView = session.participants;
  const meetingLocal: MeetingLocalSnapshot = session.local;
  const meetingPolicy: MeetingPolicy = session.policy;
  const meetingSessionCapabilities: MeetingSessionCapabilities = session.capabilities();
  const meetingRecorder: MeetingRecorder = session.createRecorder();
  const meetingSnapshot: MeetingSnapshot = { participants: [], tracks: [] };
  const meetingTrack: MeetingTrack = { id: 't', participantId: 'p', source: 'mic' };
  const meetingTrackEvent: MeetingTrackEvent = { action: 'published', track: meetingTrack };
  const meetingChat: MeetingChatMessage = { id: 'c', participantId: 'p', text: 'hi' };
  const meetingReaction: MeetingReaction = { participantId: 'p', emoji: 'x' };
  const meetingHand: MeetingHand = { participantId: 'p', raised: true };
  const meetingRecording: MeetingRecordingState = { active: false };
  const meetingAction: MeetingActionResult = { status: 'ok' };
  const meetingRole: MeetingRole = 'member';
  const meetingLayer: MeetingLayer = 'high';
  const meetingSource: MeetingSource = 'mic';
  const meetingMode: MeetingBudgetMode = 'normal';
  const meetingErrorCode: MeetingErrorCode = 'unavailable';
  const onMeetingState: MeetingSessionEvents['state'] = (_state: MeetingState) => undefined;
  void [
    meetingOptions, meetingView, meetingLocal, meetingPolicy, meetingSessionCapabilities, meetingRecorder,
    meetingSnapshot, meetingTrack, meetingTrackEvent, meetingChat, meetingReaction, meetingHand,
    meetingRecording, meetingAction, meetingRole, meetingLayer, meetingSource, meetingMode,
    meetingErrorCode, onMeetingState,
  ];

  // @ts-expect-error Call ringing event carries a boolean, not a number
  call.on('ringing', (_wrong: number) => undefined);
}
