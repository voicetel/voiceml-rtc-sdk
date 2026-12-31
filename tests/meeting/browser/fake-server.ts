// A two-participant fake meeting service for the real-browser test. It keeps
// signaling on loopback and relays SDP between the two browsers; it is not a
// media relay, TURN server, or a test of network loss.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error: ws has no bundled type declarations in this package.
import { WebSocketServer } from 'ws';
import { FAKE_MEETING_POLICY } from '../../helpers/fake-meeting-server.js';
import type {
  MeetingParticipant,
  MeetingPolicy,
  MeetingSource,
  MeetingTrack,
} from '../../../src/meeting/types.js';

interface WsSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (error: unknown) => void): void;
}

interface WsServer {
  handleUpgrade(
    request: IncomingMessage,
    socket: unknown,
    head: Buffer,
    callback: (socket: WsSocket, request: IncomingMessage) => void,
  ): void;
  close(callback?: () => void): void;
}

export interface BrowserCapturedRequest {
  participantId: string;
  operation: string;
  body: unknown;
}

interface PendingTrack {
  trackId: string;
  mid: string;
  source: MeetingSource;
}

interface PendingPublish {
  participantId: string;
  sdp: string;
  tracks: PendingTrack[];
  response: ServerResponse;
  delivered: boolean;
  completed: boolean;
  answered: Set<string>;
}

interface PendingSubscription {
  publish: PendingPublish;
  trackIds: string[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function eventTrack(participantId: string, track: PendingTrack): MeetingTrack {
  return {
    id: track.trackId,
    participantId,
    source: track.source,
    mid: track.mid,
  };
}

/** A small, deterministic two-browser signaling and SDP relay. */
export class BrowserFakeMeetingServer {
  readonly requests: BrowserCapturedRequest[] = [];

  private readonly participantTokens = new Map<string, string>([
    ['p1', 'browser-p1-token'],
    ['p2', 'browser-p2-token'],
  ]);
  private readonly participants = new Map<string, MeetingParticipant>();
  private readonly roomTracks = new Map<string, MeetingTrack>();
  private readonly pendingPublishes: PendingPublish[] = [];
  private readonly pendingSubscriptions = new Map<string, PendingSubscription>();
  private readonly readySockets = new Set<WsSocket>();
  private readonly socketParticipants = new Map<WsSocket, string>();
  private readonly sockets = new Set<WsSocket>();
  private server: Server | undefined;
  private wss: WsServer | undefined;
  private seq = 0;
  private trackCounter = 0;

  tokenFor(participantId: string): string {
    const token = this.participantTokens.get(participantId);
    if (token === undefined) throw new Error(`Unknown fake participant: ${participantId}`);
    return token;
  }

  get url(): string {
    const address = this.server?.address();
    if (address === undefined || address === null || typeof address === 'string') {
      throw new Error('fake browser meeting server is not started');
    }
    return `http://127.0.0.1:${(address as AddressInfo).port}`;
  }

  requestsFor(operation: string): BrowserCapturedRequest[] {
    return this.requests.filter((request) => request.operation === operation);
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      void this.handleHttp(request, response).catch(() => {
        if (!response.writableEnded) this.respondJson(response, 500, { error: { code: 'unavailable' } });
      });
    });
    this.wss = new WebSocketServer({ noServer: true }) as WsServer;
    this.server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/meet/v1/events' || this.wss === undefined) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => this.handleSocket(ws));
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    return this;
  }

  async stop(): Promise<void> {
    for (const pending of this.pendingPublishes) {
      if (!pending.response.writableEnded) pending.response.end();
    }
    for (const ws of [...this.sockets]) ws.terminate();
    this.sockets.clear();
    this.readySockets.clear();
    this.socketParticipants.clear();
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = undefined;
    }
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private participantForToken(token: string): string | undefined {
    for (const [participantId, candidate] of this.participantTokens) {
      if (candidate === token) return participantId;
    }
    return undefined;
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const rawBody = await this.readBody(request);
    let body: unknown;
    try {
      body = rawBody === '' ? undefined : JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
    const authorization = request.headers.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : '';
    const participantId = this.participantForToken(token) ?? '';
    const operation = url.pathname.startsWith('/meet/v1/') ? url.pathname.slice('/meet/v1/'.length) : url.pathname;
    this.requests.push({ participantId, operation, body });
    if (request.method !== 'POST' || participantId === '') {
      this.respondJson(response, participantId === '' ? 401 : 405, {
        error: { code: participantId === '' ? 'unauthorized' : 'not_allowed', message: 'Request refused.' },
      });
      return;
    }
    const input = record(body);
    switch (operation) {
      case 'session':
        this.handleSession(participantId, response);
        return;
      case 'publish':
        this.handlePublish(participantId, input, response);
        return;
      case 'subscribe':
        this.handleSubscribe(participantId, input, response);
        return;
      case 'answer':
        this.handleAnswer(participantId, input, response);
        return;
      case 'unpublish':
        this.handleUnpublish(participantId, input, response);
        return;
      case 'leave':
        this.handleLeave(participantId, response);
        return;
      case 'unsubscribe':
      case 'layers':
      case 'state':
      case 'usage':
      case 'chat':
      case 'reaction':
        this.respondJson(response, 200, {});
        return;
      default:
        this.respondJson(response, 404, { error: { code: 'ended', message: 'No such operation.' } });
    }
  }

  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
  }

  private handleSession(participantId: string, response: ServerResponse): void {
    const participant: MeetingParticipant = {
      id: participantId,
      displayName: participantId === 'p1' ? 'Alice' : 'Bob',
      role: 'member',
      state: { micMuted: false, cameraOff: false, hand: false, speaking: false },
    };
    this.participants.set(participantId, participant);
    const policy: MeetingPolicy = structuredClone(FAKE_MEETING_POLICY);
    // Larger than what a preview captures, so that adopting its camera has to raise it.
    Object.assign(policy.camera.high, { width: 1280, height: 720, frameRate: 30 });
    this.respondJson(response, 200, {
      participantId,
      role: participant.role,
      iceServers: [],
      policy,
      snapshot: {
        roomId: 'browser-room',
        participants: [...this.participants.values()],
        tracks: [...this.roomTracks.values()],
        seq: this.seq,
      },
      eventsUrl: '/meet/v1/events',
      heartbeatSeconds: 30,
    });
    this.broadcast('participant.joined', participant);
    this.maybeDeliver();
  }

  private handlePublish(participantId: string, input: Record<string, unknown>, response: ServerResponse): void {
    const descriptors = Array.isArray(input.tracks) ? input.tracks : [];
    const tracks: PendingTrack[] = descriptors.map((descriptor, index) => {
      const item = record(descriptor);
      const trackId = `browser-track-${++this.trackCounter}`;
      const mid = typeof item.mid === 'string' && item.mid !== '' ? item.mid : String(index);
      const source = item.source as MeetingSource;
      this.roomTracks.set(trackId, eventTrack(participantId, { trackId, mid, source }));
      return { trackId, mid, source };
    });
    this.pendingPublishes.push({
      participantId,
      sdp: typeof input.sdp === 'string' ? input.sdp : '',
      tracks,
      response,
      delivered: false,
      completed: false,
      answered: new Set<string>(),
    });
    // The response is completed by the other browser's answer. This makes the
    // fake relay use the real publisher and subscriber peer connections.
    this.maybeDeliver();
  }

  private handleSubscribe(participantId: string, input: Record<string, unknown>, response: ServerResponse): void {
    const requested = Array.isArray(input.tracks) ? input.tracks.map((item) => record(item).trackId) : [];
    const trackIds = requested.filter((id): id is string => typeof id === 'string');
    const publish = this.pendingPublishes.find((candidate) =>
      !candidate.completed && candidate.participantId !== participantId &&
      trackIds.length > 0 && trackIds.every((id) => candidate.tracks.some((track) => track.trackId === id)));
    if (publish === undefined) {
      this.respondJson(response, 409, { error: { code: 'conflict', message: 'No pending publication for subscription.' } });
      return;
    }
    this.pendingSubscriptions.set(participantId, { publish, trackIds });
    this.respondJson(response, 200, {
      sdp: publish.sdp,
      tracks: trackIds.map((trackId) => ({
        trackId,
        mid: publish.tracks.find((track) => track.trackId === trackId)!.mid,
      })),
    });
  }

  private handleAnswer(participantId: string, input: Record<string, unknown>, response: ServerResponse): void {
    const subscription = this.pendingSubscriptions.get(participantId);
    if (subscription === undefined) {
      this.respondJson(response, 200, {});
      return;
    }
    this.pendingSubscriptions.delete(participantId);
    const publish = subscription.publish;
    for (const trackId of subscription.trackIds) publish.answered.add(trackId);
    if (publish.tracks.every((track) => publish.answered.has(track.trackId))) {
      publish.completed = true;
      if (!publish.response.writableEnded) {
        this.respondJson(publish.response, 200, {
          sdp: typeof input.sdp === 'string' ? input.sdp : '',
          tracks: publish.tracks.map((track) => ({ mid: track.mid, trackId: track.trackId })),
        });
      }
    }
    this.respondJson(response, 200, {});
    this.maybeDeliver();
  }

  private handleUnpublish(participantId: string, input: Record<string, unknown>, response: ServerResponse): void {
    const mids = Array.isArray(input.mids) ? input.mids.filter((mid): mid is string => typeof mid === 'string') : [];
    for (const publish of this.pendingPublishes) {
      if (publish.participantId !== participantId) continue;
      for (const track of publish.tracks) {
        if (!mids.includes(track.mid) || !this.roomTracks.has(track.trackId)) continue;
        const removed = eventTrack(participantId, track);
        this.roomTracks.delete(track.trackId);
        this.broadcast('track.unpublished', removed);
      }
    }
    this.respondJson(response, 200, {});
  }

  private handleLeave(participantId: string, response: ServerResponse): void {
    for (const [trackId, track] of [...this.roomTracks]) {
      if (track.participantId !== participantId) continue;
      this.roomTracks.delete(trackId);
      this.broadcast('track.unpublished', track);
    }
    this.participants.delete(participantId);
    this.broadcast('participant.left', { id: participantId });
    this.respondJson(response, 200, {});
  }

  private handleSocket(ws: WsSocket): void {
    this.sockets.add(ws);
    let hello = false;
    ws.on('message', (data: unknown) => {
      let message: Record<string, unknown>;
      try {
        message = record(JSON.parse(String(data)));
      } catch {
        ws.close(4400, 'malformed');
        return;
      }
      if (!hello) {
        const participantId = this.participantForToken(typeof message.token === 'string' ? message.token : '');
        if (message.type !== 'hello' || participantId === undefined) {
          ws.close(4401, 'unauthorized');
          return;
        }
        hello = true;
        this.readySockets.add(ws);
        this.socketParticipants.set(ws, participantId);
        this.maybeDeliver();
        return;
      }
      if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    });
    ws.on('close', () => {
      this.sockets.delete(ws);
      this.readySockets.delete(ws);
      this.socketParticipants.delete(ws);
    });
    ws.on('error', () => undefined);
  }

  private broadcast(type: string, data: unknown): void {
    this.seq += 1;
    const frame = JSON.stringify({ seq: this.seq, type, data });
    for (const ws of [...this.readySockets]) {
      try {
        ws.send(frame);
      } catch {
        // A socket closing during cleanup needs no further event.
      }
    }
  }

  private maybeDeliver(): void {
    const active = this.pendingPublishes.find((publish) => publish.delivered && !publish.completed);
    if (active !== undefined) return;
    const next = this.pendingPublishes.find((publish) => !publish.delivered && !publish.completed);
    if (next === undefined) return;
    const recipients = [...this.readySockets].filter((ws) => this.socketParticipants.get(ws) !== next.participantId);
    if (recipients.length === 0) return;
    this.broadcast('snapshot', {
      roomId: 'browser-room',
      participants: [...this.participants.values()],
      tracks: [...this.roomTracks.values()],
      seq: this.seq + 1,
    });
    next.delivered = true;
  }

  private respondJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.writableEnded) return;
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  }
}
