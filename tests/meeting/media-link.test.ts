import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import {
  MEDIA_CONNECT_MS,
  MEDIA_DIAGNOSTICS_TIMEOUT_MS,
  MEDIA_INTERRUPTION_MS,
  MediaLink,
} from '../../src/meeting/media-link.js';
import { Meeting, type MeetingSession } from '../../src/meeting/session.js';
import { MeetingError, MeetingState, type MeetingMediaDiagnostics } from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import {
  FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection, StatefulConnection,
} from '../helpers/fake-meeting-media.js';
import { FakeStatsReport } from '../helpers/fake-meeting-receive.js';

function link(pc: FakeRTCPeerConnection = new StatefulConnection(undefined)) {
  const onConnected = vi.fn();
  const onLost = vi.fn();
  return {
    pc: pc as StatefulConnection, onConnected, onLost,
    link: new MediaLink(pc as unknown as RTCPeerConnection, { onConnected, onLost }),
  };
}

async function isSettled(promise: Promise<void>): Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  return settled;
}

function report(entries: Array<[string, Record<string, unknown>]>): RTCStatsReport {
  return new FakeStatsReport(entries) as unknown as RTCStatsReport;
}

function withStats(pc: StatefulConnection, stats: () => Promise<RTCStatsReport>): StatefulConnection {
  (pc as unknown as { getStats: () => Promise<RTCStatsReport> }).getStats = stats;
  return pc;
}

function lostDiagnostics(onLost: ReturnType<typeof vi.fn>): Promise<MeetingMediaDiagnostics> {
  return onLost.mock.calls[0]![0] as Promise<MeetingMediaDiagnostics>;
}

describe('a watched media connection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); FakeRTCPeerConnection.reset(); });

  it('is lost once when it fails, and stays unready until the watch ends', async () => {
    const h = link();
    h.link.expect();
    h.pc.move('connected');
    expect(h.onConnected).toHaveBeenCalledTimes(1);
    h.pc.move('failed');
    h.pc.move('failed');
    await vi.advanceTimersByTimeAsync(MEDIA_CONNECT_MS * 2);
    expect(h.onLost).toHaveBeenCalledTimes(1);
    expect(h.pc.watched).toBe(false);
    const ready = h.link.ready();
    expect(await isSettled(ready)).toBe(false);
    h.link.stop();
    expect(await isSettled(ready)).toBe(true);
    expect(await isSettled(h.link.ready())).toBe(true);
  });

  it('forgives an interruption that heals and gives up on one that does not', async () => {
    const h = link();
    h.link.expect();
    h.pc.move('connected');
    h.pc.move('disconnected');
    await vi.advanceTimersByTimeAsync(MEDIA_INTERRUPTION_MS - 1);
    h.pc.move('connected');
    await vi.advanceTimersByTimeAsync(MEDIA_INTERRUPTION_MS * 2);
    expect(h.onLost).not.toHaveBeenCalled();
    h.pc.move('disconnected');
    h.pc.move('connecting');
    await vi.advanceTimersByTimeAsync(MEDIA_INTERRUPTION_MS);
    expect(h.onLost).toHaveBeenCalledTimes(1);
  });

  it('is lost when it does not come up in time after the negotiation', async () => {
    const h = link();
    await vi.advanceTimersByTimeAsync(MEDIA_CONNECT_MS * 2);
    expect(await isSettled(h.link.ready())).toBe(true);
    h.link.expect();
    h.link.expect();
    h.pc.move('connecting');
    const ready = h.link.ready();
    await vi.advanceTimersByTimeAsync(MEDIA_CONNECT_MS - 1);
    expect(h.onLost).not.toHaveBeenCalled();
    expect(await isSettled(ready)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.onLost).toHaveBeenCalledTimes(1);
  });

  it('starts no limit for a connection that is up or has failed before the answer was sent', async () => {
    const up = link();
    up.pc.move('connected');
    up.link.expect();
    const down = link();
    down.pc.move('failed');
    down.link.expect();
    await vi.advanceTimersByTimeAsync(MEDIA_CONNECT_MS * 2);
    expect(up.onLost).not.toHaveBeenCalled();
    expect(down.onLost).toHaveBeenCalledTimes(1);
    expect(await isSettled(down.link.ready())).toBe(false);
  });

  it('reports nothing after the watch ended, and does not judge a browser that names no state', async () => {
    const h = link();
    h.link.expect();
    h.link.stop();
    h.pc.move('failed');
    const silent = link(new FakeRTCPeerConnection(undefined));
    silent.link.expect();
    await vi.advanceTimersByTimeAsync(MEDIA_CONNECT_MS * 2);
    expect(h.onLost).not.toHaveBeenCalled();
    expect(silent.onLost).not.toHaveBeenCalled();
    expect(await isSettled(silent.link.ready())).toBe(true);
  });

  it('reports states, negotiation age, candidate counts and tried pairs without addresses', async () => {
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    const pc = withStats(new StatefulConnection(undefined), async () => report([
      ['l1', { type: 'local-candidate', candidateType: 'host', protocol: 'udp', address: '192.0.2.10' }],
      ['l2', { type: 'local-candidate', candidateType: 'srflx', protocol: 'udp', address: '198.51.100.2' }],
      ['l3', { type: 'local-candidate', candidateType: 'host', protocol: 'tcp', address: '2001:db8::1' }],
      ['l4', { type: 'local-candidate', candidateType: 'host', protocol: 'udp', address: '192.0.2.11' }],
      ['r1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '203.0.113.5' }],
      ['r2', { type: 'remote-candidate', candidateType: 'relay', protocol: 'tcp', ip: '2001:db8::2' }],
      ['p1', { type: 'candidate-pair', state: 'failed', requestsSent: 1 }],
      ['c1', { type: 'codec', mimeType: 'video/VP8' }],
    ]));
    const h = link(pc);
    h.link.expect();
    h.pc.move('connected');
    h.pc.iceConnectionState = 'failed';
    await vi.advanceTimersByTimeAsync(250);
    h.pc.move('failed');
    const diagnostics = await lostDiagnostics(h.onLost);
    expect(diagnostics).toEqual({
      everConnected: true,
      connectionState: 'failed',
      iceConnectionState: 'failed',
      negotiationAgeMs: 250,
      localCandidates: [
        { type: 'host', protocol: 'tcp', addressFamily: 'ipv6', count: 1 },
        { type: 'host', protocol: 'udp', addressFamily: 'ipv4', count: 2 },
        { type: 'srflx', protocol: 'udp', addressFamily: 'ipv4', count: 1 },
      ],
      remoteCandidates: [
        { type: 'host', protocol: 'udp', addressFamily: 'ipv4', count: 1 },
        { type: 'relay', protocol: 'tcp', addressFamily: 'ipv6', count: 1 },
      ],
      pairTried: true,
    });
    const serialized = JSON.stringify(diagnostics);
    for (const secret of ['192.0.2.10', '192.0.2.11', '198.51.100.2', '203.0.113.5', '2001:db8::1', '2001:db8::2', 'VP8']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it.each([
    [
      'no local candidate',
      [['r1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '203.0.113.5' }]],
      [],
      [{ type: 'host', protocol: 'udp', addressFamily: 'ipv4', count: 1 }],
    ],
    [
      'no remote candidate',
      [['l1', { type: 'local-candidate', candidateType: 'srflx', protocol: 'tcp', address: '198.51.100.2' }]],
      [{ type: 'srflx', protocol: 'tcp', addressFamily: 'ipv4', count: 1 }],
      [],
    ],
  ])('reports the candidates it has when there is %s', async (_name, entries, local, remote) => {
    const list = entries as Array<[string, Record<string, unknown>]>;
    const pc = withStats(new StatefulConnection(undefined), async () => report(list));
    const h = link(pc);
    h.link.expect();
    h.pc.move('failed');
    await expect(lostDiagnostics(h.onLost)).resolves.toMatchObject({
      localCandidates: local,
      remoteCandidates: remote,
      pairTried: false,
    });
  });

  it('reports whether any candidate pair was tried, including pairs that all failed', async () => {
    const waiting = link(withStats(new StatefulConnection(undefined), async () => report([
      ['p1', { type: 'candidate-pair', state: 'waiting' }],
      ['p2', { type: 'candidate-pair', state: 'frozen' }],
    ])));
    waiting.link.expect();
    waiting.pc.move('failed');
    await expect(lostDiagnostics(waiting.onLost)).resolves.toMatchObject({ pairTried: false });

    const failed = link(withStats(new StatefulConnection(undefined), async () => report([
      ['p1', { type: 'candidate-pair', state: 'failed' }],
      ['p2', { type: 'candidate-pair', state: 'failed' }],
    ])));
    failed.link.expect();
    failed.pc.move('failed');
    await expect(lostDiagnostics(failed.onLost)).resolves.toMatchObject({ pairTried: true });
  });

  it('distinguishes a connection dropped after it was up from one that never connected', async () => {
    const up = link();
    up.link.expect();
    up.pc.move('connected');
    up.pc.move('failed');
    await expect(lostDiagnostics(up.onLost)).resolves.toMatchObject({ everConnected: true });

    const never = link();
    never.link.expect();
    never.pc.move('failed');
    await expect(lostDiagnostics(never.onLost)).resolves.toMatchObject({ everConnected: false });

    const early = link();
    early.pc.move('failed');
    await expect(lostDiagnostics(early.onLost)).resolves.toMatchObject({
      everConnected: false,
      negotiationAgeMs: null,
    });
  });

  it('reports what it has when the browser has no statistics or the statistics fail', async () => {
    const none = link();
    none.link.expect();
    none.pc.move('failed');
    await expect(lostDiagnostics(none.onLost)).resolves.toEqual({
      everConnected: false,
      connectionState: 'failed',
      iceConnectionState: 'new',
      negotiationAgeMs: 0,
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    });

    const rejected = link(withStats(new StatefulConnection(undefined), async () => {
      throw new Error('getStats refused');
    }));
    rejected.link.expect();
    rejected.pc.move('failed');
    await expect(lostDiagnostics(rejected.onLost)).resolves.toMatchObject({
      connectionState: 'failed',
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    });
  });

  it('does not wait forever for statistics that never arrive', async () => {
    const h = link(withStats(new StatefulConnection(undefined), () => new Promise<RTCStatsReport>(() => undefined)));
    h.link.expect();
    h.pc.move('failed');
    const pending = lostDiagnostics(h.onLost);
    await vi.advanceTimersByTimeAsync(MEDIA_DIAGNOSTICS_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({
      connectionState: 'failed',
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    });
  });
});

describe('a meeting whose media connection fails', () => {
  const servers: FakeMeetingServer[] = [];
  const sessions: MeetingSession[] = [];

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.destroy();
    vi.unstubAllGlobals();
    FakeRTCPeerConnection.reset();
    for (const server of servers.splice(0)) await server.stop();
  });

  async function until(condition: () => boolean): Promise<void> {
    await vi.waitFor(() => { expect(condition()).toBe(true); }, { timeout: 3000, interval: 3 });
  }

  /** One participant with a microphone, in a room where someone else publishes one too. */
  async function open() {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);
    server.snapshot = {
      ...server.snapshot,
      tracks: [{ id: 'theirs', participantId: 'p2', source: 'mic', mid: '0' }],
    };
    const media = new FakeMediaDevices();
    const track = new FakeMediaTrack('audio', 'mic');
    media.queueAudio(new FakeMediaStream([track]));
    vi.stubGlobal('navigator', { mediaDevices: media });
    vi.stubGlobal('RTCPeerConnection', StatefulConnection);
    const sockets: Array<{ readyState: number }> = [];
    const session = await Meeting.connect({
      url: server.url, token: server.token, audio: true, video: false, playAudio: false,
      webSocket: class extends (WebSocket as unknown as typeof globalThis.WebSocket) {
        constructor(url: string | URL) {
          super(url);
          sockets.push(this);
        }
      },
    });
    sessions.push(session);
    const states: string[] = [];
    const errors: string[] = [];
    const errorObjects: MeetingError[] = [];
    session.on('state', (state) => { states.push(state); });
    session.on('error', (error) => { errors.push(error.message); errorObjects.push(error); });
    await until(() => server.requestsFor('publish').length === 1 && server.requestsFor('answer').length === 1);
    return { server, session, states, errors, errorObjects, track, sockets };
  }

  function sides(): { publish: StatefulConnection; receive: StatefulConnection } {
    const live = (FakeRTCPeerConnection.instances as StatefulConnection[]).filter((pc) => !pc.closed);
    return {
      publish: live.find((pc) => pc.transceivers.length > 0)!,
      receive: live.find((pc) => pc.transceivers.length === 0)!,
    };
  }

  it.each(['publish', 'receive'] as const)('replaces both connections when the %s one fails, and keeps the capture', async (side) => {
    const h = await open();
    const before = sides();
    before.publish.move('connected');
    before.receive.move('connected');
    before[side].move('failed');
    expect(h.session.state).toBe(MeetingState.Reconnecting);
    await until(() => h.server.requestsFor('publish').length === 2 && h.server.requestsFor('answer').length === 2);
    expect(h.states).toEqual(['reconnecting', 'connected']);
    expect(h.errors).toEqual(['The meeting media connection was lost.']);
    expect(h.server.requestsFor('session')).toHaveLength(2);
    // The first event socket was closed, so the room has one of this participant.
    await until(() => h.sockets[0]!.readyState === 3);
    expect(h.sockets.map((socket) => socket.readyState)).toEqual([3, 1]);
    expect(before.publish.closed && before.receive.closed).toBe(true);
    expect(before.publish.watched || before.receive.watched).toBe(false);
    expect(h.track.readyState).toBe('live');
    // The late event of a replaced connection starts nothing.
    before[side].move('failed');
    expect(h.session.state).toBe(MeetingState.Connected);
  });

  it('changes the receive session only once its connection is up', async () => {
    const h = await open();
    h.server.sendEvent('track.published', { id: 'more', participantId: 'p3', source: 'mic', mid: '0' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.server.requestsFor('subscribe')).toHaveLength(1);
    sides().receive.move('connected');
    await until(() => h.server.requestsFor('subscribe').length === 2);
  });

  it('starts nothing for a session that was closed', async () => {
    const h = await open();
    const { publish, receive } = sides();
    h.session.destroy();
    publish.move('failed');
    receive.move('failed');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.errors).toEqual([]);
    expect(h.server.requestsFor('session')).toHaveLength(1);
  });

  it('replaces a connection that failed before the session was open', async () => {
    const h = await open();
    h.session.destroy();
    let first = true;
    vi.stubGlobal('RTCPeerConnection', class extends StatefulConnection {
      override async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
        await super.setLocalDescription(description);
        if (first && this.transceivers.length === 0) {
          first = false;
          this.move('failed');
        }
      }
    });
    const session = await Meeting.connect({
      url: h.server.url, token: h.server.token, audio: false, video: false, playAudio: false,
      // The events open late, so that the media fails before them.
      webSocket: class {
        constructor(url: string) {
          const socket = new (WebSocket as unknown as new (address: string) => globalThis.WebSocket)(url);
          const listen = socket.addEventListener.bind(socket) as (type: string, listener: (event: Event) => void) => void;
          socket.addEventListener = ((type: string, listener: (event: Event) => void) => {
            listen(type, type === 'open' ? (event) => { setTimeout(() => { listener(event); }, 50); } : listener);
          }) as typeof socket.addEventListener;
          return socket;
        }
      } as unknown as typeof globalThis.WebSocket,
    });
    sessions.push(session);
    const errors: string[] = [];
    session.on('error', (error) => { errors.push(error.message); });
    expect(session.state).toBe(MeetingState.Connected);
    expect(first).toBe(false);
    await until(() => h.server.requestsFor('session').length === 3);
    expect(errors).toEqual(['The meeting media connection was lost.']);
  });

  it('attaches media diagnostics only to media failures, not to a closed event socket', async () => {
    const h = await open();
    const { publish } = sides();
    publish.move('connected');
    publish.iceConnectionState = 'failed';
    publish.move('failed');
    await until(() => h.server.requestsFor('publish').length === 2);
    expect(h.errorObjects[0]).toBeInstanceOf(MeetingError);
    expect(h.errorObjects[0]?.media).toMatchObject({
      side: 'publish',
      everConnected: true,
      connectionState: 'failed',
      iceConnectionState: 'failed',
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    });
    expect(h.errorObjects[0]?.media?.negotiationAgeMs).toEqual(expect.any(Number));

    h.server.closeSockets(4000, 'network lost');
    await until(() => h.errorObjects.some((error) => error.message === 'network lost'));
    const socketError = h.errorObjects.find((error) => error.message === 'network lost');
    expect(socketError?.media).toBeUndefined();
  });
});
