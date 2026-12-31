import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { VERSION } from '../../src/index.js';
import { InvalidArgumentError, InvalidStateError } from '../../src/errors.js';
import { detectMeetingCapabilities, Meeting, MeetingSession, PAGE_LEAVE_HOLD_MS } from '../../src/meeting/session.js';
import {
  MEETING_LEAVE_TIMEOUT_MS,
  MEETING_REQUEST_TIMEOUT_MESSAGE,
  MEETING_REQUEST_TIMEOUT_MS,
} from '../../src/meeting/signaling.js';
import { RECOVERY_FIRST_DELAY_MS } from '../../src/meeting/recovery.js';
import { MeetingError, MeetingState } from '../../src/meeting/types.js';
import type {
  MeetingActionResult,
  MeetingBudgetMode,
  MeetingChatMessage,
  MeetingHand,
  MeetingMutedEvent,
  MeetingParticipantsView,
  MeetingReaction,
  MeetingRecordingState,
  MeetingRemoteTrack,
  MeetingTrackEvent,
} from '../../src/meeting/types.js';
import {
  FAKE_MEETING_POLICY,
  FakeMeetingServer,
  type FakeMeetingServerOptions,
} from '../helpers/fake-meeting-server.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection } from '../helpers/fake-meeting-media.js';
import { FakeReceivePeerConnection } from '../helpers/fake-meeting-receive.js';

const wsCtor = WebSocket as unknown as typeof globalThis.WebSocket;
const servers: FakeMeetingServer[] = [];
const sessions: MeetingSession[] = [];

async function startServer(options?: FakeMeetingServerOptions): Promise<FakeMeetingServer> {
  const server = new FakeMeetingServer(options);
  await server.start();
  servers.push(server);
  return server;
}

async function openSession(server: FakeMeetingServer, extra: Partial<Parameters<typeof Meeting.connect>[0]> = {}): Promise<MeetingSession> {
  const session = await Meeting.connect({
    url: server.url,
    token: server.token,
    webSocket: wsCtor,
    ...extra,
  });
  sessions.push(session);
  await server.waitForHello();
  return session;
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      session.destroy();
    } catch {
      // An already closed session is fine.
    }
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeRTCPeerConnection.reset();
  FakeReceivePeerConnection.reset();
});

function meetingSessionResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    participantId: 'p1',
    role: 'member',
    iceServers: [{ urls: 'stun:stun.example.invalid:3478' }],
    policy: FAKE_MEETING_POLICY,
    snapshot: {
      roomId: 'room-1',
      code: 'abc',
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [],
    },
    eventsUrl: '/meet/v1/events',
    heartbeatSeconds: 0,
    ...overrides,
  };
}

class OpenMeetingSocket extends EventTarget {
  readyState = 0;
  closedWith: number | undefined;
  readonly sent: string[] = [];

  constructor(readonly url: string) {
    super();
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closedWith = code;
    this.readyState = 3;
    const event = new Event('close') as Event & { code: number; reason: string };
    event.code = code;
    event.reason = '';
    queueMicrotask(() => this.dispatchEvent(event));
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index++) {
    await Promise.resolve();
  }
}

describe('Meeting.connect and the room model', () => {
  it('opens /meet/v1/session, sends the token only in auth and hello, and exposes frozen snapshots', async () => {
    const server = await startServer();
    const session = await openSession(server);

    expect(session.state).toBe(MeetingState.Connected);
    expect(session.local).toMatchObject({
      participantId: 'p1',
      role: 'member',
      displayName: 'Alice',
      micMuted: false,
      cameraOff: false,
      hand: false,
      sharingScreen: false,
    });

    const request = server.requestsFor('session')[0];
    expect(request.method).toBe('POST');
    expect(request.query).toBe('');
    expect(request.authorization).toBe(`Bearer ${server.token}`);
    expect(request.body).toEqual({
      protocol: 'voiceml-meeting/v1',
      client: { name: '@voicetel.com/voiceml-rtc', version: VERSION },
      capabilities: { audio: false, video: false, screenShare: false, recorder: false },
    });
    expect(server.upgradeUrls).toEqual(['/meet/v1/events']);
    expect(server.upgradeUrls[0]).not.toContain(server.token);
    expect(server.receivedMessages[0]).toEqual({ type: 'hello', token: server.token });

    const policy = session.policy;
    expect(policy.camera.high).toMatchObject({ rid: 'h', width: 640, height: 360 });
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.camera.high)).toBe(true);

    const view = session.participants;
    expect(view.byId.p1?.displayName).toBe('Alice');
    expect(view.byId.p1?.state).toEqual({ micMuted: false, cameraOff: false, hand: false, speaking: false });
    expect(view.byTrack).toEqual({});
    expect(view.bySource.p1).toEqual({});
    expect(view.activeSpeakerId).toBeNull();
    expect(view.recording).toBe(false);
    expect(view.budgetMode).toBe('normal');
    expect(view.locked).toBe(false);
    expect(view.chatDisabled).toBe(false);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.byId.p1)).toBe(true);
    expect(Object.isFrozen(view.byId.p1!.state)).toBe(true);
    expect(Object.isFrozen(view.bySource.p1)).toBe(true);

    const caps = session.capabilities();
    expect(session.remoteTracks).toEqual([]);
    expect(caps.audio.supported).toBe(false);
    expect(caps.audio.reason).toContain('microphone');
    expect(caps.video.reason).toContain('camera');
    expect(caps.screenShare.reason).toContain('screen');
    expect(caps.recorder.reason).toContain('MediaRecorder');
    caps.audio.supported = true;
    expect(session.capabilities().audio.supported).toBe(false);
  });

  it('reports browser capabilities from the environment', () => {
    const missing = detectMeetingCapabilities();
    expect(missing.video.supported).toBe(false);
    expect(missing.screenShare.supported).toBe(false);
    expect(missing.recorder.supported).toBe(false);

    const mediaDevices = { getUserMedia: () => Promise.resolve(), getDisplayMedia: () => Promise.resolve() };
    vi.stubGlobal('navigator', { mediaDevices });
    vi.stubGlobal('RTCPeerConnection', class {});
    vi.stubGlobal('MediaRecorder', class {});
    const full = detectMeetingCapabilities();
    expect(full.audio).toEqual({ supported: true });
    expect(full.video).toEqual({ supported: true });
    expect(full.screenShare).toEqual({ supported: true });
    expect(full.recorder).toEqual({ supported: true });

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => Promise.resolve() } });
    vi.stubGlobal('MediaRecorder', undefined);
    const partial = detectMeetingCapabilities();
    expect(partial.audio.supported).toBe(true);
    expect(partial.video.supported).toBe(true);
    expect(partial.screenShare.supported).toBe(false);
    expect(partial.recorder.supported).toBe(false);
  });

  it('rejects invalid options and failed session responses', async () => {
    await expect(Meeting.connect({ url: '', token: 't' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(Meeting.connect({ url: 'http://127.0.0.1:1', token: '  ' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(Meeting.connect({ url: 'ftp://example.com', token: 't' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(Meeting.connect({ url: 'https://user:pass@example.com', token: 't' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(Meeting.connect({ url: 'https://example.com/?a=1', token: 't' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(Meeting.connect(null as unknown as Parameters<typeof Meeting.connect>[0])).rejects.toBeInstanceOf(InvalidArgumentError);

    const server = await startServer();
    server.failNext('session', 401, 'unauthorized', 'Token is not valid.');
    await expect(Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor }))
      .rejects.toMatchObject({ name: 'MeetingError', code: 'unauthorized', status: 401, message: 'Token is not valid.' });
    expect(server.hellos).toEqual([]);

    const valid = {
      participantId: 'p1',
      role: 'member',
      iceServers: [],
      policy: server.policy,
      snapshot: server.snapshot,
      eventsUrl: '/meet/v1/events',
      heartbeatSeconds: 30,
    };
    const malformed: unknown[] = [
      {},
      { ...valid, role: 'boss' },
      { ...valid, policy: {} },
      { ...valid, snapshot: { participants: 'bad', tracks: [] } },
      { ...valid, iceServers: 'bad' },
      { ...valid, eventsUrl: 'javascript:alert(1)' },
    ];
    for (const body of malformed) {
      server.enqueue('session', { status: 200, body });
      await expect(Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor }))
        .rejects.toMatchObject({ name: 'MeetingError', code: 'unavailable' });
    }
  });
});

describe('remote tracks, lobby and notices', () => {
  it('reports remote tracks, plays audio by default, delegates output device, and closes cleanly', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const createdElements: Array<Record<string, unknown>> = [];
    const body = { appendChild: (element: { parentNode?: unknown }) => { element.parentNode = { removeChild: () => undefined }; } };
    vi.stubGlobal('document', {
      body,
      createElement: () => {
        const element: Record<string, unknown> = {
          hidden: false, style: {}, setAttribute: () => undefined, autoplay: false, srcObject: null,
          play: () => Promise.resolve(), pause: () => undefined, parentNode: null,
          setSinkId: (deviceId: string) => { element.sink = deviceId; return Promise.resolve(); },
        };
        createdElements.push(element);
        return element;
      },
    });
    const server = await startServer();
    server.snapshot = {
      roomId: 'r1',
      code: 'abc',
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        { id: 'p3', displayName: 'Carol', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [
        { id: 't1', participantId: 'p2', source: 'mic' },
        { id: 't2', participantId: 'p3', source: 'camera' },
      ],
    };
    const session = await openSession(server);
    const subscribed: unknown[] = [];
    const unsubscribed: unknown[] = [];
    const lobby: unknown[] = [];
    const notices: unknown[] = [];
    session.on('error', () => undefined);
    session.on('trackSubscribed', (track) => subscribed.push(track));
    session.on('trackUnsubscribed', (track) => unsubscribed.push(track));
    session.on('lobby', (waiting) => lobby.push(waiting));
    session.on('notice', (notice) => notices.push(notice));
    await waitFor(() => FakeReceivePeerConnection.instances.length === 1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    const microphone = new FakeMediaTrack('audio', 'remote-mic');
    const camera = new FakeMediaTrack('video', 'remote-camera');
    pc.emitTrack('mid-1', microphone);
    pc.emitTrack('mid-2', camera);
    await waitFor(() => session.remoteTracks.length === 2);
    expect(subscribed).toHaveLength(2);
    expect(session.remoteTracks[0]).toMatchObject({
      trackId: 't1', participantId: 'p2', source: 'mic', kind: 'audio', track: microphone,
    });
    expect(session.remoteTracks[1]).toMatchObject({ trackId: 't2', source: 'camera', kind: 'video' });
    expect(Object.isFrozen(session.remoteTracks[0])).toBe(true);
    expect(Object.isFrozen(session.remoteTracks)).toBe(true);
    expect(createdElements).toHaveLength(1);
    expect(createdElements[0]!.srcObject).toMatchObject({ getTracks: expect.any(Function) });
    await expect(session.setOutputDevice('speaker-1')).resolves.toEqual({ status: 'ok' });
    expect(createdElements[0]!.sink).toBe('speaker-1');

    server.sendEvent('lobby', { waiting: [{ id: 'w1', displayName: 'Guest', kind: 'guest' }] });
    server.sendEvent('notice', { code: 'recording', message: 'Recording started' });
    await waitFor(() => lobby.length === 1 && notices.length === 1);
    expect(lobby[0]).toEqual([{ id: 'w1', displayName: 'Guest', kind: 'guest' }]);
    expect(Object.isFrozen(lobby[0])).toBe(true);
    expect(notices[0]).toEqual({ code: 'recording', message: 'Recording started' });
    expect(Object.isFrozen(notices[0])).toBe(true);
    server.sendRaw(JSON.stringify({ seq: 99, type: 'lobby', data: { waiting: [{ id: 1 }] } }));
    server.sendRaw(JSON.stringify({ seq: 100, type: 'notice', data: { code: 'x' } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lobby).toHaveLength(1);
    expect(notices).toHaveLength(1);

    microphone.end();
    await waitFor(() => session.remoteTracks.length === 1);
    expect(unsubscribed).toHaveLength(1);
    await session.leave();
    expect(session.remoteTracks).toEqual([]);
  });

  it('emits trackUnsubscribed for held tracks when closing or terminating while reconnecting', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const setup = async (): Promise<{
      server: FakeMeetingServer;
      session: MeetingSession;
      unsubscribed: MeetingRemoteTrack[];
    }> => {
      const server = await startServer();
      server.snapshot = {
        roomId: 'r1',
        code: 'abc',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p3', displayName: 'Carol', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [
          { id: 't1', participantId: 'p2', source: 'mic' },
          { id: 't2', participantId: 'p3', source: 'camera' },
        ],
      };
      const session = await openSession(server, { playAudio: false });
      const unsubscribed: MeetingRemoteTrack[] = [];
      session.on('error', () => undefined);
      session.on('trackUnsubscribed', (track) => unsubscribed.push(track));
      const pcIndex = FakeReceivePeerConnection.instances.length;
      await waitFor(() => FakeReceivePeerConnection.instances.length === pcIndex + 1);
      const pc = FakeReceivePeerConnection.instances[pcIndex]!;
      pc.emitTrack('mid-1', new FakeMediaTrack('audio', 'old-mic'));
      pc.emitTrack('mid-2', new FakeMediaTrack('video', 'old-camera'));
      await waitFor(() => session.remoteTracks.length === 2);
      return { server, session, unsubscribed };
    };

    const closing = await setup();
    closing.server.failNext('session', 503, 'unavailable', 'down');
    closing.server.closeSockets(4000, 'network lost');
    await waitFor(() => closing.session.state === MeetingState.Reconnecting &&
      closing.server.requestsFor('session').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closing.session.remoteTracks).toHaveLength(2);
    expect(closing.unsubscribed).toEqual([]);
    closing.session.destroy();
    expect(closing.unsubscribed.map((track) => track.trackId).sort()).toEqual(['t1', 't2']);
    expect(closing.session.remoteTracks).toEqual([]);

    const terminal = await setup();
    terminal.server.failNext('session', 403, 'removed', 'You were removed.');
    terminal.server.closeSockets(4000, 'network lost');
    await waitFor(() => terminal.session.state === MeetingState.Closed);
    expect(terminal.unsubscribed.map((track) => track.trackId).sort()).toEqual(['t1', 't2']);
    expect(terminal.session.remoteTracks).toEqual([]);
  });

  it('replaces remote tracks and audio playback across a successful reconnect without duplicate events', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const createdElements: Array<{
      hidden: boolean; style: Record<string, string>; autoplay: boolean; srcObject: unknown;
      parentNode: unknown; pauseCalls: number;
      setAttribute(name: string, value: string): void;
      play(): Promise<void>;
      pause(): void;
      setSinkId(deviceId: string): Promise<void>;
    }> = [];
    const body = {
      children: [] as Array<(typeof createdElements)[number]>,
      appendChild(element: (typeof createdElements)[number]) {
        body.children.push(element);
        element.parentNode = body;
        return element;
      },
      removeChild(element: (typeof createdElements)[number]) {
        const index = body.children.indexOf(element);
        if (index >= 0) body.children.splice(index, 1);
        element.parentNode = null;
        return element;
      },
    };
    vi.stubGlobal('document', {
      body,
      createElement: () => {
        const element = {
          hidden: false,
          style: {},
          autoplay: false,
          srcObject: null as unknown,
          parentNode: null as unknown,
          pauseCalls: 0,
          setAttribute: () => undefined,
          play: () => Promise.resolve(),
          pause() { element.pauseCalls += 1; },
          setSinkId: () => Promise.resolve(),
        };
        createdElements.push(element);
        return element;
      },
    });
    const server = await startServer();
    server.snapshot = {
      roomId: 'r1',
      code: 'abc',
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [{ id: 't1', participantId: 'p2', source: 'mic' }],
    };
    const session = await openSession(server);
    const subscribed: MeetingRemoteTrack[] = [];
    const unsubscribed: MeetingRemoteTrack[] = [];
    session.on('error', () => undefined);
    session.on('trackSubscribed', (track) => subscribed.push(track));
    session.on('trackUnsubscribed', (track) => unsubscribed.push(track));
    await waitFor(() => FakeReceivePeerConnection.instances.length === 1);
    const firstPc = FakeReceivePeerConnection.instances[0]!;
    const firstTrack = new FakeMediaTrack('audio', 'first-mic');
    firstPc.emitTrack('mid-1', firstTrack);
    await waitFor(() => session.remoteTracks.length === 1 && subscribed.length === 1);
    expect(createdElements).toHaveLength(1);
    const firstElement = createdElements[0]!;

    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Connected &&
      unsubscribed.length === 1 && session.remoteTracks.length === 0);
    expect(unsubscribed[0]?.trackId).toBe('t1');
    expect(firstElement.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(firstElement.parentNode).toBeNull();

    await waitFor(() => FakeReceivePeerConnection.instances.length === 2);
    const secondPc = FakeReceivePeerConnection.instances[1]!;
    const secondTrack = new FakeMediaTrack('audio', 'replacement-mic');
    secondPc.emitTrack('mid-1', secondTrack);
    await waitFor(() => session.remoteTracks.length === 1 && subscribed.length === 2);
    expect(session.remoteTracks[0]?.track).toBe(secondTrack);
    expect(subscribed[1]?.track).toBe(secondTrack);
    expect(createdElements).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(subscribed).toHaveLength(2);
    expect(unsubscribed).toHaveLength(1);
    expect(session.remoteTracks[0]?.track).toBe(secondTrack);
  });

  it('does not play audio when playAudio is false', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const createElement = vi.fn();
    vi.stubGlobal('document', { body: { appendChild: () => undefined }, createElement });
    const server = await startServer();
    server.snapshot = {
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [{ id: 't1', participantId: 'p2', source: 'mic' }],
    };
    const session = await openSession(server, { playAudio: false });
    await waitFor(() => FakeReceivePeerConnection.instances.length === 1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('mid-1', new FakeMediaTrack('audio', 'mic'));
    await waitFor(() => session.remoteTracks.length === 1);
    expect(createElement).not.toHaveBeenCalled();
    await expect(session.setOutputDevice('speaker')).resolves.toMatchObject({
      status: 'unsupported', reason: 'Remote audio playback is disabled.',
    });
  });

  it('adopts a preview after opening without a second getUserMedia and exposes device helpers', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const devices = await Meeting.listDevices();
    expect(devices.map((device) => device.kind)).toContain('audiooutput');
    const preview = Meeting.createPreview();
    const previewTrack = new FakeMediaTrack('audio', 'preview-mic');
    media.queueAudio(new FakeMediaStream([previewTrack]));
    await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });
    expect(media.calls).toHaveLength(1);
    expect(preview.microphone).toBe(previewTrack);

    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const server = await startServer();
    const session = await openSession(server, { audio: true, preview });
    await waitFor(() => server.requestsFor('publish').length === 1);
    expect(media.calls).toHaveLength(1);
    const publishBody = server.requestsFor('publish')[0]?.body as { tracks?: Array<{ source: string }> } | undefined;
    expect(publishBody?.tracks?.map((item) => item.source)).toEqual(['mic']);
    expect(preview.microphone).toBeNull();
    expect(session.local.micMuted).toBe(false);
    await waitFor(() => session.localTracks.length === 1);
    expect(session.localTracks[0]?.track).toBe(previewTrack);

    const changes: number[] = [];
    session.on('localTracks', (tracks) => changes.push(tracks.length));
    session.destroy();
    expect(changes).toEqual([0]);
    expect(session.localTracks).toEqual([]);
  });

  it('raises an error once connect() has resolved when the preview cannot be published', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const preview = Meeting.createPreview();
    const track = new FakeMediaTrack('audio', 'preview-mic');
    media.queueAudio(new FakeMediaStream([track]));
    await preview.startMicrophone();
    const server = await startServer();
    server.failNext('publish', 403, 'not_allowed', 'Guests cannot publish.');

    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor, preview });
    sessions.push(session);
    const errors: MeetingError[] = [];
    session.on('error', (error) => errors.push(error));
    await waitFor(() => errors.length > 0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(MeetingError);
    expect(errors[0]?.code).toBe('not_allowed');
    expect(errors[0]?.message).toContain('The meeting preview could not be published');
    expect(session.state).toBe(MeetingState.Connected);
  });

  it('does not raise an error for a refused fallback microphone capture', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const preview = Meeting.createPreview();
    previewMedia.queueVideo(new FakeMediaStream([new FakeMediaTrack('video', 'preview-camera')]));
    await expect(preview.startCamera()).resolves.toEqual({ status: 'ok' });

    const sessionMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: sessionMedia });
    sessionMedia.queueAudio(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const server = await startServer();
    const session = await openSession(server, { audio: true, video: true, preview });
    const errors: MeetingError[] = [];
    session.on('error', (error) => errors.push(error));

    await waitFor(() => sessionMedia.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).toEqual([]);
    expect(session.localTracks.map((track) => track.source)).toEqual(['camera']);
    expect(session.state).toBe(MeetingState.Connected);
  });

  it('closes with an error and does not retry when the service answers not_configured', async () => {
    const server = await startServer();
    server.failNext('session', 403, 'not_configured', 'Meetings are not configured.');
    await expect(Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor }))
      .rejects.toMatchObject({ code: 'not_configured', status: 403 });
    expect(server.requestsFor('session')).toHaveLength(1);
    expect(server.hellos).toEqual([]);
  });
});

describe('events and the room model', () => {
  it('applies participant, track, speaker, interaction and status events in order', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const errors: MeetingError[] = [];
    const participantsEvents: MeetingParticipantsView[] = [];
    const trackEvents: MeetingTrackEvent[] = [];
    const speakers: Array<string | null> = [];
    const chats: MeetingChatMessage[] = [];
    const reactions: MeetingReaction[] = [];
    const hands: MeetingHand[] = [];
    const recordings: MeetingRecordingState[] = [];
    const modes: MeetingBudgetMode[] = [];
    const muted: MeetingMutedEvent[] = [];
    session.on('error', (error) => errors.push(error));
    session.on('participants', (view) => participantsEvents.push(view));
    session.on('track', (event) => trackEvents.push(event));
    session.on('speaker', (participantId) => speakers.push(participantId));
    session.on('chat', (message) => chats.push(message));
    session.on('reaction', (reaction) => reactions.push(reaction));
    session.on('hand', (hand) => hands.push(hand));
    session.on('recording', (recording) => recordings.push(recording));
    session.on('mode', (mode) => modes.push(mode));
    session.on('muted', (event) => muted.push(event));

    server.sendEvent('participant.joined', {
      id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: true },
    });
    server.sendEvent('participant.updated', { id: 'p2', displayName: 'Bobby', state: { hand: true } });
    server.sendEvent('track.published', {
      id: 't1', participantId: 'p2', source: 'camera', mid: 'm1', layer: 'high', muted: false,
    });
    await waitFor(() => session.participants.byTrack.t1 !== undefined);
    expect(session.participants.byId.p2).toMatchObject({
      displayName: 'Bobby',
      role: 'member',
      state: { micMuted: true, cameraOff: false, hand: true, speaking: false },
    });
    expect(session.participants.bySource.p2?.camera).toEqual({
      id: 't1', participantId: 'p2', source: 'camera', mid: 'm1', layer: 'high', muted: false,
    });
    expect(trackEvents[0]).toMatchObject({ action: 'published', track: { id: 't1' } });

    server.sendEvent('speaker', { participantId: 'p2' });
    server.sendEvent('chat', { id: 'c1', participantId: 'p2', text: 'hello' });
    server.sendEvent('reaction', { participantId: 'p2', emoji: '👍' });
    server.sendEvent('hand', { participantId: 'p2', raised: false });
    server.sendEvent('recording', { active: true, recordingId: 'rec-1', participantId: 'p1' });
    server.sendEvent('mode', { mode: 'audio_only' });
    server.sendEvent('muted', { participantId: 'p1', mic: true, camera: true, screen: false });
    await waitFor(() => session.participants.recording && session.policy.budgetMode === 'audio_only');
    expect(session.participants.activeSpeakerId).toBe('p2');
    expect(speakers).toEqual(['p2']);
    expect(chats).toEqual([{ id: 'c1', participantId: 'p2', text: 'hello' }]);
    expect(reactions).toEqual([{ participantId: 'p2', emoji: '👍' }]);
    expect(hands).toEqual([{ participantId: 'p2', raised: false }]);
    expect(recordings).toEqual([{ active: true, recordingId: 'rec-1', participantId: 'p1' }]);
    expect(modes).toEqual(['audio_only']);
    expect(muted).toEqual([{ participantId: 'p1', mic: true, camera: true, screen: false }]);
    expect(session.local).toMatchObject({ micMuted: true, cameraOff: true });
    expect(session.participants.byId.p2?.state.hand).toBe(false);
    expect(session.participants.budgetMode).toBe('audio_only');

    server.sendEvent('track.unpublished', {
      id: 't1', participantId: 'p2', source: 'camera', mid: 'm1', layer: 'high', muted: false,
    });
    await waitFor(() => session.participants.byTrack.t1 === undefined);
    expect(trackEvents[1]).toMatchObject({ action: 'unpublished', track: { id: 't1' } });

    server.sendEvent('participant.left', { id: 'p2' });
    await waitFor(() => session.participants.byId.p2 === undefined);
    expect(session.participants.activeSpeakerId).toBeNull();

    // A fresh snapshot replaces the model and updates the policy mode.
    server.sendEvent('snapshot', {
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'host', state: { micMuted: false, cameraOff: false, hand: false, speaking: true } },
        { id: 'p3', displayName: 'Carol', role: 'guest', state: { micMuted: false, cameraOff: true, hand: true, speaking: false } },
      ],
      tracks: [{ id: 't3', participantId: 'p3', source: 'mic' }],
      activeSpeakerId: 'p1',
      recording: false,
      budgetMode: 'normal',
      locked: true,
      chatDisabled: true,
    });
    await waitFor(() => session.participants.byId.p3 !== undefined);
    expect(session.participants.byId.p2).toBeUndefined();
    expect(session.participants.byTrack.t3?.source).toBe('mic');
    expect(session.participants.locked).toBe(true);
    expect(session.participants.chatDisabled).toBe(true);
    expect(session.policy.budgetMode).toBe('normal');
    expect(session.local.role).toBe('host');

    // Duplicate and stale sequence numbers are ignored; the next one is applied.
    const before = chats.length;
    server.sendEvent('chat', { id: 'c2', participantId: 'p1', text: 'newer' }, 100);
    await waitFor(() => chats.length === before + 1);
    server.sendEvent('chat', { id: 'c3', participantId: 'p1', text: 'stale' }, 99);
    server.sendEvent('chat', { id: 'c4', participantId: 'p1', text: 'duplicate' }, 100);
    server.sendEvent('chat', { id: 'c5', participantId: 'p1', text: 'newest' }, 101);
    await waitFor(() => chats.length === before + 2);
    expect(chats.slice(before).map((message) => message.text)).toEqual(['newer', 'newest']);

    // Malformed and unknown event frames are reported and do not stop later events.
    server.sendRaw('not-json');
    server.sendRaw(JSON.stringify({ seq: 1, type: 'unknown', data: {} }));
    server.sendRaw(JSON.stringify({ seq: 1, type: 'chat', data: null }));
    await waitFor(() => errors.length >= 3);
    expect(errors.every((error) => error instanceof MeetingError && error.code === 'unavailable')).toBe(true);
    server.sendEvent('chat', { id: 'c6', participantId: 'p1', text: 'still works' }, 102);
    await waitFor(() => chats.some((message) => message.id === 'c6'));
  });

  it('updates local hand state once and ignores its echoed event', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const hands: MeetingHand[] = [];
    session.on('hand', (hand) => hands.push(hand));

    await session.setHand(true);
    expect(server.lastRequest('state')?.body).toEqual({ hand: true });
    expect(session.local.hand).toBe(true);
    expect(hands).toEqual([{ participantId: 'p1', raised: true }]);

    server.sendEvent('hand', { participantId: 'p1', raised: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hands).toHaveLength(1);

    server.sendEvent('hand', { participantId: 'p1', raised: false });
    await waitFor(() => hands.length === 2);
    expect(session.local.hand).toBe(false);
    expect(hands[1]).toEqual({ participantId: 'p1', raised: false });

    await expect(session.setHand('yes' as unknown as boolean)).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('stops the local camera and refuses a new one when a snapshot lowers the budget mode', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const camera = new FakeMediaTrack('video', 'camera');
    media.queueVideo(new FakeMediaStream([camera]));
    const server = await startServer();
    const session = await openSession(server);
    await expect(session.startVideo()).resolves.toEqual({ status: 'ok' });

    // A snapshot that keeps the mode leaves the publication alone.
    server.sendEvent('snapshot', { ...server.snapshot, budgetMode: 'normal', locked: true });
    await waitFor(() => session.participants.locked);
    expect(camera.readyState).toBe('live');
    expect(server.requestsFor('unpublish')).toHaveLength(0);

    server.sendEvent('snapshot', { ...server.snapshot, budgetMode: 'audio_only' });
    await waitFor(() => server.requestsFor('unpublish').length === 1);
    expect(session.participants.budgetMode).toBe('audio_only');
    expect(session.policy.budgetMode).toBe('audio_only');
    await waitFor(() => camera.readyState === 'ended');
    expect((await session.startVideo()).status).not.toBe('ok');

    // Back at normal, the camera can start again.
    server.sendEvent('snapshot', { ...server.snapshot, budgetMode: 'normal' });
    await waitFor(() => session.policy.budgetMode === 'normal');
    media.queueVideo(new FakeMediaStream([new FakeMediaTrack('video', 'camera-2')]));
    await expect(session.startVideo()).resolves.toEqual({ status: 'ok' });
  });

  it('stops receiving video when a snapshot lowers the budget mode', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const server = await startServer();
    server.snapshot = {
      ...server.snapshot,
      participants: [
        ...server.snapshot.participants,
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [
        { id: 't1', participantId: 'p2', source: 'mic' },
        { id: 't2', participantId: 'p2', source: 'camera' },
      ],
    };
    const session = await openSession(server, { playAudio: false });
    await waitFor(() => server.requestsFor('answer').length === 1);

    server.sendEvent('snapshot', { ...server.snapshot, budgetMode: 'audio_only' });
    await waitFor(() => server.requestsFor('unsubscribe').length === 1);
    expect(server.lastRequest('unsubscribe')?.body).toEqual({ mids: ['mid-2'] });
    expect(session.participants.budgetMode).toBe('audio_only');
  });

  it('sends chat and reactions, validates input and maps service errors', async () => {
    const server = await startServer();
    const session = await openSession(server);

    await session.sendChat(' Hello there ');
    expect(server.lastRequest('chat')?.body).toMatchObject({ text: ' Hello there ' });
    expect((server.lastRequest('chat')?.body as { id: string }).id).not.toBe('');

    await session.sendChat('again', 'my-id');
    expect(server.lastRequest('chat')?.body).toEqual({ id: 'my-id', text: 'again' });

    await session.sendReaction('🎉');
    expect(server.lastRequest('reaction')?.body).toEqual({ emoji: '🎉' });

    await expect(session.sendChat('')).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(session.sendChat('x'.repeat(2001))).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(session.sendChat('ok', '')).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(session.sendReaction('  ')).rejects.toBeInstanceOf(InvalidArgumentError);

    server.failNext('chat', 429, 'rate_limited', 'Slow down.');
    await expect(session.sendChat('limited')).rejects.toMatchObject({
      name: 'MeetingError', code: 'rate_limited', status: 429, message: 'Slow down.',
    });
  });

  it('reports forced mute, removes and ended as terminal events', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const removals: Array<string | undefined> = [];
    const endings: Array<string | undefined> = [];
    const states: MeetingState[] = [];
    session.on('removed', (reason) => removals.push(reason));
    session.on('ended', (reason) => endings.push(reason));
    session.on('state', (state) => states.push(state));
    session.on('error', () => undefined);

    server.sendEvent('removed', { reason: 'Host removed you.' });
    await waitFor(() => session.state === MeetingState.Closed);
    expect(removals).toEqual(['Host removed you.']);
    expect(states.at(-1)).toBe(MeetingState.Closed);
    expect(server.lastRequest('leave')).toBeUndefined();

    const server2 = await startServer();
    const session2 = await openSession(server2);
    const endings2: Array<string | undefined> = [];
    const states2: MeetingState[] = [];
    session2.on('ended', (reason) => endings2.push(reason));
    session2.on('state', (state) => states2.push(state));
    session2.on('error', () => undefined);
    server2.sendEvent('ended', {});
    await waitFor(() => session2.state === MeetingState.Closed);
    expect(endings2).toEqual([undefined]);
    expect(states2.at(-1)).toBe(MeetingState.Closed);
  });
});

describe('media seams, leaving and failure paths', () => {
  it('delegates media controls to the publishing and subscribing seams', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const results: Array<MeetingActionResult> = await Promise.all([
      session.setMicrophoneEnabled(false),
      session.startVideo(),
      session.stopVideo(),
      session.startScreenShare(),
      session.stopScreenShare(),
      session.selectCamera('cam-2'),
      session.selectMicrophone('mic-2'),
      session.setOutputDevice('speaker-2'),
      session.setLayer('t1', 'high'),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'ok', 'unsupported', 'ok', 'unsupported', 'ok', 'ok', 'ok', 'unsupported', 'failed',
    ]);
    for (const result of results.filter((item) => item.status !== 'ok')) {
      expect(result.reason).toEqual(expect.any(String));
    }
    await expect(session.setLayer('t1', 'medium' as unknown as 'high')).rejects.toBeInstanceOf(InvalidArgumentError);

    const recorder = session.createRecorder();
    expect(recorder.state).toBe('unsupported');
    expect(recorder.unsupportedReason).toContain('recording');
    await recorder.start();
    await recorder.stop();
    expect(recorder.state).toBe('unsupported');
  });

  it('leaves through the contract, closes everything and refuses later calls', async () => {
    const server = await startServer({ heartbeatSeconds: 0.02 });
    const session = await openSession(server);
    const states: MeetingState[] = [];
    session.on('state', (state) => states.push(state));

    await session.leave();
    expect(session.state).toBe(MeetingState.Closed);
    expect(states).toEqual([MeetingState.Closed]);
    expect(server.lastRequest('leave')?.body).toEqual({});
    const pingsBefore = server.pings.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.pings.length).toBeLessThanOrEqual(pingsBefore + 1);

    await session.leave();
    expect(server.requestsFor('leave')).toHaveLength(1);
    await expect(session.sendChat('x')).rejects.toBeInstanceOf(InvalidStateError);
    await expect(session.sendReaction('x')).rejects.toBeInstanceOf(InvalidStateError);
    await expect(session.setHand(true)).rejects.toBeInstanceOf(InvalidStateError);
    await expect(session.setMicrophoneEnabled(true)).rejects.toBeInstanceOf(InvalidStateError);
    expect(() => session.createRecorder()).toThrow(InvalidStateError);
  });

  it('closes the session even when the leave request fails', async () => {
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    server.failNext('leave', 503, 'unavailable', 'Try later.');
    await expect(session.leave()).rejects.toMatchObject({ code: 'unavailable', status: 503 });
    expect(session.state).toBe(MeetingState.Closed);
  });

  it('bounds leave when the leave request never settles, stops local tracks and resolves', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const media = new FakeMediaDevices();
    const track = new FakeMediaTrack('audio', 'preview-mic');
    media.queueAudio(new FakeMediaStream([track]));
    vi.stubGlobal('navigator', { mediaDevices: media });
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    let leaveSignal: AbortSignal | undefined;
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === '/meet/v1/leave') {
        leaveSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }
      if (path === '/meet/v1/session') return Promise.resolve(jsonResponse(meetingSessionResponse()));
      if (path === '/meet/v1/publish') return Promise.resolve(jsonResponse({ sdp: 'answer', tracks: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
    const preview = Meeting.createPreview();
    await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });
    const session = await Meeting.connect({
      url: 'https://meet.example',
      token: 't',
      audio: true,
      preview,
      fetch: fetchImpl,
      webSocket: OpenMeetingSocket as unknown as typeof WebSocket,
    });
    sessions.push(session);
    await waitFor(() => FakeRTCPeerConnection.instances[0]?.remoteDescription !== null);

    vi.useFakeTimers();
    let outcome: unknown;
    const leaving = session.leave().then(
      () => { outcome = 'resolved'; },
      (error: unknown) => { outcome = error; },
    );
    await vi.advanceTimersByTimeAsync(MEETING_LEAVE_TIMEOUT_MS - 1);
    await flushMicrotasks();
    expect(outcome).toBeUndefined();
    expect(session.state).toBe(MeetingState.Connected);
    expect(track.stopCount).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await leaving;
    expect(outcome).toBe('resolved');
    expect(session.state).toBe(MeetingState.Closed);
    expect(track.stopCount).toBe(1);
    expect(leaveSignal?.aborted).toBe(true);
  });

  it('rejects Meeting.connect when the session request never settles', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const captured = Meeting.connect({
      url: 'https://meet.example',
      token: 't',
      fetch: fetchImpl,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MEETING_REQUEST_TIMEOUT_MS);
    await expect(captured).resolves.toMatchObject({
      name: 'MeetingError', code: 'unavailable', message: MEETING_REQUEST_TIMEOUT_MESSAGE,
    });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timers after destroy while a subscribe request is pending', async () => {
    vi.useFakeTimers();
    const response = meetingSessionResponse({
      snapshot: {
        roomId: 'room-1',
        code: 'abc',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [{ id: 't1', participantId: 'p2', source: 'mic' }],
      },
    });
    let subscribeCalls = 0;
    let subscribeSignal: AbortSignal | undefined;
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === '/meet/v1/session') return Promise.resolve(jsonResponse(response));
      if (path === '/meet/v1/subscribe') {
        subscribeCalls += 1;
        subscribeSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
    const session = await Meeting.connect({
      url: 'https://meet.example',
      token: 't',
      fetch: fetchImpl,
      webSocket: OpenMeetingSocket as unknown as typeof WebSocket,
    });
    sessions.push(session);
    await flushMicrotasks();
    expect(subscribeCalls).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    session.destroy();
    await flushMicrotasks();
    expect(subscribeSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroy closes locally without a leave request and is idempotent', async () => {
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    const states: MeetingState[] = [];
    session.on('state', (state) => states.push(state));
    session.destroy();
    session.destroy();
    expect(session.state).toBe(MeetingState.Closed);
    expect(states).toEqual([MeetingState.Closed]);
    expect(server.requestsFor('leave')).toEqual([]);
    await expect(session.sendChat('x')).rejects.toBeInstanceOf(InvalidStateError);

    const fresh = await startServer();
    const other = await openSession(fresh);
    const pings = fresh.pings.length;
    await other.leave();
    expect(fresh.pings.length).toBeGreaterThanOrEqual(pings);
  });

  it('reconnects state on an unexpected event socket close until destroyed', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const states: MeetingState[] = [];
    const errors: MeetingError[] = [];
    session.on('state', (state) => states.push(state));
    session.on('error', (error) => errors.push(error));

    server.failNext('session', 503, 'unavailable', 'down');
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting && server.requestsFor('session').length === 2);
    expect(states).toEqual([MeetingState.Reconnecting]);
    expect(errors[0]).toBeInstanceOf(MeetingError);
    expect(errors[0].message).toBe('network lost');
    await expect(session.sendChat('x')).rejects.toBeInstanceOf(InvalidStateError);

    session.destroy();
    expect(session.state).toBe(MeetingState.Closed);
    expect(states.at(-1)).toBe(MeetingState.Closed);
  });

  it('reports a closed socket without a reason and heartbeat pings', async () => {
    const server = await startServer({ heartbeatSeconds: 0.02 });
    const session = await openSession(server);
    const errors: MeetingError[] = [];
    session.on('error', (error) => errors.push(error));
    await server.waitForPings(1);
    expect(server.pings.length).toBeGreaterThanOrEqual(1);

    server.closeSockets(1000, '');
    await waitFor(() => errors.length === 1);
    expect(errors[0].message).toBe('The meeting event connection closed.');
    session.destroy();
  });
});

describe('listener failures in session event handling', () => {
  function reportedErrors(): unknown[] {
    const errors: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
    return errors;
  }

  it('still handles a host mute when participants and muted listeners throw', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const preview = Meeting.createPreview();
    const previewTrack = new FakeMediaTrack('audio', 'host-mute-listener-mic');
    media.queueAudio(new FakeMediaStream([previewTrack]));
    await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });

    const server = await startServer();
    const errors = reportedErrors();
    const participantsError = new Error('participants listener failed');
    const mutedError = new Error('muted listener failed');
    const session = await openSession(server, { audio: true, preview });
    await waitFor(() => session.localTracks.length === 1 && server.requestsFor('publish').length === 1);
    session.on('participants', () => { throw participantsError; });
    session.on('muted', () => { throw mutedError; });

    server.sendEvent('muted', { participantId: 'p1', mic: true });
    await waitFor(() => previewTrack.enabled === false);
    expect(session.local.micMuted).toBe(true);
    expect(errors).toContain(participantsError);
    expect(errors).toContain(mutedError);
  });

  it('still subscribes and unsubscribes remote tracks when participants and track listeners throw', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const server = await startServer();
    server.snapshot = {
      ...server.snapshot,
      participants: [
        ...server.snapshot.participants,
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [],
    };
    const session = await openSession(server, { playAudio: false });
    const errors = reportedErrors();
    const participantsError = new Error('participants listener failed');
    const trackError = new Error('track listener failed');
    session.on('participants', () => { throw participantsError; });
    session.on('track', () => { throw trackError; });

    server.sendEvent('track.published', {
      id: 't1', participantId: 'p2', source: 'mic', mid: 'm1', layer: 'high', muted: false,
    });
    await waitFor(() => server.requestsFor('subscribe').length === 1);
    expect(server.lastRequest('subscribe')?.body).toEqual({ tracks: [{ trackId: 't1' }] });
    await waitFor(() => server.requestsFor('answer').length === 1);
    expect(session.participants.byTrack.t1).toBeDefined();

    server.sendEvent('track.unpublished', {
      id: 't1', participantId: 'p2', source: 'mic', mid: 'm1', layer: 'high', muted: false,
    });
    await waitFor(() => server.requestsFor('unsubscribe').length === 1);
    expect(server.lastRequest('unsubscribe')?.body).toEqual({ mids: ['mid-1'] });
    expect(session.participants.byTrack.t1).toBeUndefined();
    expect(errors).toContain(participantsError);
    expect(errors).toContain(trackError);
  });

  it('finishes closing the session when terminal and state listeners throw', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const errors = reportedErrors();

    for (const type of ['removed', 'ended'] as const) {
      const media = new FakeMediaDevices();
      vi.stubGlobal('navigator', { mediaDevices: media });
      const preview = Meeting.createPreview();
      const previewTrack = new FakeMediaTrack('audio', `${type}-listener-mic`);
      media.queueAudio(new FakeMediaStream([previewTrack]));
      await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });

      const server = await startServer();
      const session = await openSession(server, { audio: true, preview });
      await waitFor(() => session.localTracks.length === 1 && server.requestsFor('publish').length === 1);
      const terminalError = new Error(`${type} listener failed`);
      const stateError = new Error('state listener failed');
      session.on(type, () => { throw terminalError; });
      session.on('state', (state) => {
        if (state === MeetingState.Closed) throw stateError;
      });

      server.sendEvent(type, { reason: 'Host ended the meeting.' });
      await waitFor(() => session.state === MeetingState.Closed);
      expect(previewTrack.stopCount).toBe(1);
      expect(errors).toContain(terminalError);
      expect(errors).toContain(stateError);
    }
  });

  it('keeps scheduling recovery when state and error listeners throw', async () => {
    const server = await startServer();
    const session = await openSession(server);
    const errors = reportedErrors();
    const stateError = new Error('state listener failed');
    const errorError = new Error('error listener failed');
    session.on('state', () => { throw stateError; });
    session.on('error', () => { throw errorError; });

    server.failNext('session', 503, 'unavailable', 'down');
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting && server.requestsFor('session').length === 2);
    expect(errors).toContain(stateError);
    expect(errors).toContain(errorError);

    session.destroy();
    expect(session.state).toBe(MeetingState.Closed);
  });

  it('reports a throwing localTracks listener without failing a media change', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const camera = new FakeMediaTrack('video', 'local-tracks-listener-camera');
    media.queueVideo(new FakeMediaStream([camera]));
    const server = await startServer();
    const session = await openSession(server);
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    session.on('localTracks', () => { throw trackError; });

    await expect(session.startVideo()).resolves.toEqual({ status: 'ok' });
    expect(session.localTracks.map((track) => track.source)).toEqual(['camera']);
    expect(errors).toContain(trackError);
  });

  it('keeps the local microphone and camera intent across a reconnect and reports it to the server', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const preview = Meeting.createPreview();
    const previewTrack = new FakeMediaTrack('audio', 'reconnect-intent-mic');
    media.queueAudio(new FakeMediaStream([previewTrack]));
    await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });
    const cameraTrack = new FakeMediaTrack('video', 'reconnect-intent-camera');
    media.queueVideo(new FakeMediaStream([cameraTrack]));

    const server = await startServer();
    server.snapshot = {
      roomId: 'room-1',
      code: 'abc',
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: true, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [],
    };
    const session = await openSession(server, { audio: true, preview });
    session.on('error', () => undefined);
    await waitFor(() => session.localTracks.length === 1 && server.requestsFor('publish').length === 1 &&
      server.requestsFor('state').length > 0);
    expect(session.local).toMatchObject({ micMuted: false, cameraOff: false });
    expect(previewTrack.enabled).toBe(true);
    expect(server.lastRequest('state')?.body).toEqual({ micMuted: false });

    await expect(session.startVideo()).resolves.toEqual({ status: 'ok' });
    expect(previewTrack.enabled).toBe(true);

    server.snapshot = {
      ...server.snapshot,
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: true, cameraOff: true, hand: false, speaking: false } },
      ],
    };
    const stateBefore = server.requestsFor('state').length;
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Connected &&
      server.requestsFor('session').length === 2 &&
      server.requestsFor('publish').length === 3 &&
      server.requestsFor('state').length > stateBefore);
    expect(session.local).toMatchObject({ micMuted: false, cameraOff: false });
    expect(session.localTracks.map((track) => track.source)).toEqual(['mic', 'camera']);
    expect(previewTrack.enabled).toBe(true);
    expect(previewTrack.stopCount).toBe(0);
    expect(cameraTrack.stopCount).toBe(0);
    expect(server.lastRequest('state')?.body).toEqual({ micMuted: false, cameraOff: false });
    expect(server.lastRequest('publish')?.body).toMatchObject({
      tracks: [{ source: 'mic' }, { source: 'camera' }],
    });
  });
});

describe('leaving the page', () => {
  function stubPageListeners(): {
    listeners: Map<string, () => void>;
    removed: string[];
  } {
    const listeners = new Map<string, () => void>();
    const removed: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: (name: string, listener: () => void) => { listeners.set(name, listener); },
      removeEventListener: (name: string) => { removed.push(name); listeners.delete(name); },
    });
    return { listeners, removed };
  }

  it('closes the session without reconnecting on pagehide', async () => {
    const page = stubPageListeners();
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    expect([...page.listeners.keys()].sort()).toEqual(['beforeunload', 'pagehide']);

    page.listeners.get('pagehide')!();
    expect(session.state).toBe(MeetingState.Closed);
    expect(page.listeners.size).toBe(0);
    expect(page.removed.sort()).toEqual(['beforeunload', 'pagehide']);
    await new Promise((resolve) => setTimeout(resolve, RECOVERY_FIRST_DELAY_MS + 50));
    expect(server.requestsFor('session')).toHaveLength(1);
    expect(server.requestsFor('leave')).toHaveLength(0);
  });

  it('holds reconnect attempts back on beforeunload and reconnects when the page stays', async () => {
    const page = stubPageListeners();
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting);

    page.listeners.get('beforeunload')!();
    expect(session.state).toBe(MeetingState.Reconnecting);
    await new Promise((resolve) => setTimeout(resolve, RECOVERY_FIRST_DELAY_MS + 50));
    expect(server.requestsFor('session')).toHaveLength(1);

    await waitFor(() => server.requestsFor('session').length === 2, 4000);
    await waitFor(() => session.state === MeetingState.Connected);
    expect(server.requestsFor('leave')).toHaveLength(0);
  });

  it('ends the session when pagehide follows beforeunload, without reconnecting', async () => {
    const page = stubPageListeners();
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting);

    page.listeners.get('beforeunload')!();
    expect(session.state).toBe(MeetingState.Reconnecting);
    page.listeners.get('pagehide')!();
    expect(session.state).toBe(MeetingState.Closed);
    expect(page.listeners.size).toBe(0);
    expect(page.removed.sort()).toEqual(['beforeunload', 'pagehide']);
    await new Promise((resolve) => setTimeout(resolve, PAGE_LEAVE_HOLD_MS + RECOVERY_FIRST_DELAY_MS + 50));
    expect(server.requestsFor('session')).toHaveLength(1);
    expect(server.hellos).toHaveLength(1);
  });

  it('does not reconnect when the socket closes just before pagehide', async () => {
    const page = stubPageListeners();
    const server = await startServer();
    const session = await openSession(server);
    session.on('error', () => undefined);
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting);
    page.listeners.get('pagehide')!();
    expect(session.state).toBe(MeetingState.Closed);
    await new Promise((resolve) => setTimeout(resolve, RECOVERY_FIRST_DELAY_MS + 80));
    expect(server.requestsFor('session')).toHaveLength(1);
    expect(server.hellos).toHaveLength(1);
  });
});
