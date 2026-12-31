import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { Meeting, MeetingSession } from '../../src/meeting/session.js';
import { MeetingState } from '../../src/meeting/types.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection } from '../helpers/fake-meeting-media.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';

// A leave or destroy while the session is reconnecting must end it for good:
// no event socket reopened, no state after Closed, nothing left pending (#436).

const RealWebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
const servers: FakeMeetingServer[] = [];
const sessions: MeetingSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.destroy();
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  vi.unstubAllGlobals();
  FakeRTCPeerConnection.reset();
});

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('MeetingSession reconnect races (#436)', () => {
  it('a leave during the reconnect session request never reopens the session', async () => {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);

    const gate = deferred();
    let sessionCalls = 0;
    let held: Promise<void> | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/meet/v1/session')) {
        sessionCalls += 1;
        if (sessionCalls === 2) {
          held = gate.promise;
          await held;
        }
      }
      return fetch(input, init);
    }) as typeof fetch;

    let sockets = 0;
    const CountingSocket = function (this: unknown, url: string) {
      sockets += 1;
      return new RealWebSocket(url);
    } as unknown as typeof globalThis.WebSocket;

    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: CountingSocket, fetch: fetchImpl });
    sessions.push(session);
    await server.waitForHello();
    const states: MeetingState[] = [];
    session.on('state', (state) => states.push(state));
    session.on('error', () => undefined);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => sessionCalls === 2 && held !== undefined);
    expect(session.state).toBe(MeetingState.Reconnecting);

    session.destroy();
    expect(session.state).toBe(MeetingState.Closed);
    gate.resolve();

    // Give the reconnect every chance to (wrongly) open a socket. The
    // canceled session request's aborted signal prevents it reaching the server.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(server.requestsFor('session')).toHaveLength(1);
    expect(sockets).toBe(1);
    expect(states).toEqual([MeetingState.Reconnecting, MeetingState.Closed]);
    expect(session.state).toBe(MeetingState.Closed);
  });

  it('a destroy while the reconnect event socket is opening ends cleanly', async () => {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);

    const stubs: StubSocket[] = [];
    let created = 0;
    class StubSocket extends EventTarget {
      readyState = 0;
      closedWith: number | undefined;
      constructor(readonly url: string) {
        super();
      }
      send(): void {
        throw new Error('a socket that never opened must not be sent to');
      }
      close(code?: number): void {
        this.closedWith = code;
        this.readyState = 3;
        const event = new Event('close') as Event & { code: number; reason: string };
        event.code = code ?? 1005;
        event.reason = '';
        queueMicrotask(() => this.dispatchEvent(event));
      }
    }
    const SocketImpl = function (this: unknown, url: string) {
      created += 1;
      if (created === 1) {
        return new RealWebSocket(url);
      }
      const stub = new StubSocket(url);
      stubs.push(stub);
      return stub;
    } as unknown as typeof globalThis.WebSocket;

    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: SocketImpl });
    sessions.push(session);
    await server.waitForHello();
    const states: MeetingState[] = [];
    session.on('state', (state) => states.push(state));
    session.on('error', () => undefined);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => stubs.length === 1);

    session.destroy();
    await waitFor(() => stubs[0].closedWith !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(stubs[0].closedWith).toBe(1000);
    expect(states).toEqual([MeetingState.Reconnecting, MeetingState.Closed]);
    expect(session.state).toBe(MeetingState.Closed);
    expect(created).toBe(2);
  });

  it('closes a reconnect event socket that opened just as the session ended', async () => {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);

    let created = 0;
    const holder: { session?: MeetingSession } = {};
    let stub: OpensThenEnds | undefined;
    class OpensThenEnds extends EventTarget {
      readyState = 0;
      closedWith: number | undefined;
      sent: string[] = [];
      constructor(readonly url: string) {
        super();
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
          // open() has resolved; its continuation runs after this task, so
          // the session ends in the window between the two.
          holder.session?.destroy();
        }, 5);
      }
      send(frame: string): void {
        this.sent.push(frame);
      }
      close(code?: number): void {
        this.closedWith = code;
        this.readyState = 3;
      }
    }
    const SocketImpl = function (this: unknown, url: string) {
      created += 1;
      if (created === 1) {
        return new RealWebSocket(url);
      }
      stub = new OpensThenEnds(url);
      return stub;
    } as unknown as typeof globalThis.WebSocket;

    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: SocketImpl });
    holder.session = session;
    sessions.push(session);
    await server.waitForHello();
    const states: MeetingState[] = [];
    session.on('state', (state) => states.push(state));
    session.on('error', () => undefined);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => stub?.closedWith !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(stub?.closedWith).toBe(1000);
    expect(states).toEqual([MeetingState.Reconnecting, MeetingState.Closed]);
    expect(session.state).toBe(MeetingState.Closed);
  });

  it('retries when the reconnect event socket fails while the session is still live', async () => {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);

    let created = 0;
    class FailsToOpen extends EventTarget {
      readyState = 0;
      constructor(readonly url: string) {
        super();
        setTimeout(() => {
          this.readyState = 3;
          this.dispatchEvent(new Event('error'));
          const event = new Event('close') as Event & { code: number; reason: string };
          event.code = 1006;
          event.reason = '';
          this.dispatchEvent(event);
        }, 5);
      }
      send(): void {}
      close(): void {}
    }
    const SocketImpl = function (this: unknown, url: string) {
      created += 1;
      return created === 2 ? new FailsToOpen(url) : new RealWebSocket(url);
    } as unknown as typeof globalThis.WebSocket;

    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: SocketImpl });
    sessions.push(session);
    await server.waitForHello();
    session.on('error', () => undefined);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Connected && created === 3, 5000);
    expect(server.requestsFor('session')).toHaveLength(3);
  });
});

describe('an event socket lost while the preview is published', () => {
  it.each(['before', 'after'] as const)('keeps the camera and microphone when the publish is refused %s the session is opened again', async (when) => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const mic = new FakeMediaTrack('audio', 'join-mic');
    const camera = new FakeMediaTrack('video', 'join-camera');
    media.queueAudio(new FakeMediaStream([mic])).queueVideo(new FakeMediaStream([camera]));
    const preview = Meeting.createPreview();
    await preview.startMicrophone();
    await preview.startCamera();

    const server = new FakeMeetingServer();
    // The service lists a participant who has published nothing as muted with the camera off.
    server.snapshot.participants[0]!.state = { micMuted: true, cameraOff: true, hand: false, speaking: false };
    await server.start();
    servers.push(server);
    server.failNext('publish', 409, 'conflict', 'the signaling session changed; retry');

    const gate = deferred();
    let publishes = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/publish') && ++publishes === 1) await gate.promise;
      return fetch(input, init);
    }) as typeof fetch;
    const session = await Meeting.connect({
      url: server.url, token: server.token, webSocket: RealWebSocket, fetch: fetchImpl, audio: true, video: true, preview,
    });
    sessions.push(session);
    const errors: string[] = [];
    session.on('error', (error) => errors.push(error.message));
    await server.waitForHello();
    await waitFor(() => publishes === 1);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => (when === 'before'
      ? session.state === MeetingState.Reconnecting
      : server.requestsFor('session').length === 2 && session.state === MeetingState.Connected));
    gate.resolve();

    await waitFor(() => server.requestsFor('publish').length === 2 && session.state === MeetingState.Connected);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.requestsFor('publish')).toHaveLength(2);
    expect(server.lastRequest('publish')?.body).toMatchObject({ tracks: [{ source: 'mic' }, { source: 'camera' }] });
    expect(session.localTracks.map((local) => local.track)).toEqual([mic, camera]);
    expect(session.local).toMatchObject({ micMuted: false, cameraOff: false });
    expect([mic.stopCount, camera.stopCount]).toEqual([0, 0]);
    expect(errors).toEqual(['network lost']);
  });
});
