// A fake voiceml-meeting/v1 server for the meeting SDK tests: the HTTP
// operations and the event WebSocket, scripted from the contract. It uses the
// same wording as the specification and never touches the network outside
// 127.0.0.1.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error: ws has no bundled type declarations in this package.
import { WebSocketServer } from 'ws';
import type {
  MeetingErrorCode,
  MeetingIceServer,
  MeetingLobbyEntry,
  MeetingNotice,
  MeetingPolicy,
  MeetingRole,
  MeetingSnapshot,
} from '../../src/meeting/types.js';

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

export interface ScriptedResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface CapturedMeetingRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  authorization: string | undefined;
  body: unknown;
  rawBody: string;
}

export interface FakeMeetingServerOptions {
  token?: string;
  participantId?: string;
  role?: MeetingRole;
  policy?: MeetingPolicy;
  iceServers?: MeetingIceServer[];
  snapshot?: MeetingSnapshot;
  heartbeatSeconds?: number;
  eventsUrl?: string;
}


/** A minimal SDP answer for a browser offer: enough for setRemoteDescription. */
function answerSdp(offer: string): string {
  const sections: Array<{ media: string; attributes: string[] }> = [];
  const sessionAttributes: string[] = [];
  let current: { media: string; attributes: string[] } | undefined;
  for (const line of offer.split(/\r?\n/)) {
    if (line.startsWith('m=')) {
      current = { media: line, attributes: [] };
      sections.push(current);
    } else if (current !== undefined) {
      current.attributes.push(line);
    } else if (line.startsWith('a=')) {
      sessionAttributes.push(line);
    }
  }
  const mids = sections.map((section) =>
    section.attributes.find((line) => line.startsWith('a=mid:'))?.slice('a=mid:'.length) ?? '');
  const answer = [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    // The offer's own group: media it rejects is not in it, and the order counts.
    sessionAttributes.find((line) => line.startsWith('a=group:BUNDLE')) ?? `a=group:BUNDLE ${mids.join(' ')}`,
    ...(sessionAttributes.includes('a=extmap-allow-mixed') ? ['a=extmap-allow-mixed'] : []),
    'a=msid-semantic: WMS *',
  ];
  for (const section of sections) {
    const attributes = section.attributes;
    const pick = (prefix: string): string | undefined =>
      (attributes.find((line) => line.startsWith(prefix)) ?? sessionAttributes.find((line) => line.startsWith(prefix)))?.slice(prefix.length);
    const direction = attributes.some((line) => line === 'a=sendonly')
      ? 'a=recvonly'
      : attributes.some((line) => line === 'a=recvonly')
        ? 'a=sendonly'
        : attributes.some((line) => line === 'a=inactive')
          ? 'a=inactive'
          : 'a=sendrecv';
    answer.push(section.media, 'c=IN IP4 0.0.0.0');
    if (attributes.some((line) => line.startsWith('a=rtcp:'))) answer.push('a=rtcp:9 IN IP4 0.0.0.0');
    answer.push(`a=ice-ufrag:${pick('a=ice-ufrag:') ?? 'fakeufrag'}`);
    answer.push(`a=ice-pwd:${pick('a=ice-pwd:') ?? 'fakeicepassword1234567890'}`);
    if (pick('a=fingerprint:') !== undefined) answer.push(`a=fingerprint:${pick('a=fingerprint:')!}`);
    answer.push('a=setup:active');
    answer.push(`a=mid:${pick('a=mid:') ?? ''}`);
    answer.push(direction);
    for (const line of attributes) {
      if (/^a=(rtpmap:|fmtp:|rtcp-fb:|rtcp-mux|rtcp-rsize|extmap:)/.test(line)) answer.push(line);
    }
  }
  return `${answer.join('\r\n')}\r\n`;
}

const DEFAULT_POLICY: MeetingPolicy = {
  camera: {
    high: { rid: 'h', width: 640, height: 360, frameRate: 24, maxBitrate: 400_000 },
    low: { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 },
  },
  screen: { rid: 'h', width: 1280, height: 720, frameRate: 5, maxBitrate: 500_000 },
  microphone: { codec: 'opus', maxBitrate: 32_000, dtx: true },
  maxHighLayers: { camera: 1, screen: 1 },
  budgetMode: 'normal',
};

function operationPath(operation: string): string {
  if (operation.startsWith('/meet/v1/')) return operation;
  if (operation.startsWith('/')) return `/meet/v1${operation}`;
  return `/meet/v1/${operation}`;
}

export class FakeMeetingServer {
  readonly token: string;
  participantId: string;
  role: MeetingRole;
  policy: MeetingPolicy;
  iceServers: MeetingIceServer[];
  snapshot: MeetingSnapshot;
  heartbeatSeconds: number;
  eventsUrl: string;

  readonly requests: CapturedMeetingRequest[] = [];
  readonly receivedMessages: unknown[] = [];
  readonly upgradeUrls: string[] = [];
  readonly hellos: string[] = [];
  readonly pings: number[] = [];
  readonly closedSockets: Array<{ code: number; reason: string }> = [];

  private readonly queued = new Map<string, ScriptedResponse[]>();
  private readonly sockets = new Set<WsSocket>();
  private readySockets = new Set<WsSocket>();
  private helloWaiters: Array<{ count: number; resolve: () => void }> = [];
  private pingWaiters: Array<{ count: number; resolve: () => void }> = [];
  private server: Server | undefined;
  private wss: WsServer | undefined;
  private seq = 0;
  private trackCounter = 0;

  constructor(options: FakeMeetingServerOptions = {}) {
    this.token = options.token ?? 'meeting-participant-token';
    this.participantId = options.participantId ?? 'p1';
    this.role = options.role ?? 'member';
    this.policy = options.policy ?? structuredClone(DEFAULT_POLICY);
    this.iceServers = options.iceServers ?? [{ urls: 'stun:stun.example.invalid:3478' }];
    this.heartbeatSeconds = options.heartbeatSeconds ?? 30;
    this.eventsUrl = options.eventsUrl ?? '/meet/v1/events';
    this.snapshot = options.snapshot ?? {
      roomId: 'room-1',
      code: 'abc-defg-hijkl',
      participants: [
        {
          id: this.participantId,
          displayName: 'Alice',
          role: this.role,
          state: { micMuted: false, cameraOff: false, hand: false, speaking: false },
        },
      ],
      tracks: [],
    };
  }

  get url(): string {
    const address = this.server?.address();
    if (!address || typeof address === 'string') {
      throw new Error('fake meeting server is not started');
    }
    return `http://127.0.0.1:${(address as AddressInfo).port}`;
  }

  get baseUrl(): string {
    return this.url;
  }

  /** Starts listening on an ephemeral loopback port. */
  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      void this.handleHttp(request, response);
    });
    this.wss = new WebSocketServer({ noServer: true }) as WsServer;
    this.server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      this.upgradeUrls.push(request.url ?? '');
      if (url.pathname !== '/meet/v1/events' || this.wss === undefined) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.handleSocket(ws);
      });
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    return this;
  }

  /** Stops the HTTP and WebSocket servers. */
  async stop(): Promise<void> {
    for (const ws of [...this.sockets]) {
      ws.terminate();
    }
    this.sockets.clear();
    this.readySockets.clear();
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

  /** Queues one scripted response for an operation path. */
  enqueue(operation: string, response: ScriptedResponse): this {
    const path = operationPath(operation);
    const queue = this.queued.get(path) ?? [];
    queue.push(response);
    this.queued.set(path, queue);
    return this;
  }

  /** Queues a contract error response for an operation. */
  failNext(operation: string, status: number, code: MeetingErrorCode, message: string): this {
    return this.enqueue(operation, { status, body: { error: { code, message } } });
  }

  /** The requests made for an operation path (or all with no argument). */
  requestsFor(operation?: string): CapturedMeetingRequest[] {
    if (operation === undefined) return [...this.requests];
    const path = operationPath(operation);
    return this.requests.filter((request) => request.path === path);
  }

  lastRequest(operation?: string): CapturedMeetingRequest | undefined {
    const list = this.requestsFor(operation);
    return list.at(-1);
  }

  /** Waits until at least count event sockets have sent a valid hello. */
  waitForHello(count = 1): Promise<void> {
    if (this.readySockets.size >= count) return Promise.resolve();
    return new Promise((resolve) => {
      this.helloWaiters.push({ count, resolve });
    });
  }

  /** Waits until at least count heartbeats have arrived. */
  waitForPings(count = 1): Promise<void> {
    if (this.pings.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      this.pingWaiters.push({ count, resolve });
    });
  }

  /** Sends a contract event to every ready event socket. */
  sendEvent(type: string, data: unknown, seq?: number): number {
    this.seq = seq ?? this.seq + 1;
    this.sendRaw(JSON.stringify({ seq: this.seq, type, data }));
    return this.seq;
  }

  /** Sends a lobby event to every ready event socket. */
  sendLobby(waiting: readonly MeetingLobbyEntry[]): number {
    return this.sendEvent('lobby', { waiting: [...waiting] });
  }

  /** Sends a notice event to every ready event socket. */
  sendNotice(notice: MeetingNotice): number {
    return this.sendEvent('notice', { ...notice });
  }

  /** Sends a raw text frame to every ready event socket. */
  sendRaw(frame: string): void {
    for (const ws of this.readySockets) {
      ws.send(frame);
    }
  }

  /** Drops every event socket, as a network loss would. */
  closeSockets(code = 1006, reason = 'network lost'): void {
    for (const ws of [...this.sockets]) {
      this.closedSockets.push({ code, reason });
      ws.close(code, reason);
    }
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
    const captured: CapturedMeetingRequest = {
      method: request.method ?? 'GET',
      path: url.pathname,
      query: url.search,
      headers: request.headers,
      authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
      body,
      rawBody,
    };
    this.requests.push(captured);
    const scripted = this.takeScripted(url.pathname);
    if (scripted !== undefined) {
      this.respondJson(response, scripted.status ?? 200, scripted.body, scripted.headers);
      return;
    }
    if (request.method !== 'POST') {
      this.respondJson(response, 405, { error: { code: 'not_allowed', message: 'Method not allowed.' } });
      return;
    }
    if (captured.authorization !== `Bearer ${this.token}`) {
      this.respondJson(response, 401, { error: { code: 'unauthorized', message: 'Unauthorized.' } });
      return;
    }
    this.respondOperation(url.pathname, body, response);
  }

  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
  }

  private takeScripted(path: string): ScriptedResponse | undefined {
    const queue = this.queued.get(path);
    if (!queue || queue.length === 0) return undefined;
    return queue.shift();
  }

  private respondOperation(path: string, body: unknown, response: ServerResponse): void {
    const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    switch (path) {
      case '/meet/v1/session':
        this.respondJson(response, 200, this.sessionResponse());
        return;
      case '/meet/v1/publish':
        this.respondJson(response, 200, this.publishResponse(input));
        return;
      case '/meet/v1/unpublish':
        this.respondJson(response, 200, {
          sdp: typeof input.sdp === 'string' && input.sdp.startsWith('v=0') ? answerSdp(input.sdp) : 'unpublish-answer',
        });
        return;
      case '/meet/v1/subscribe':
        this.respondJson(response, 200, this.subscribeResponse(input));
        return;
      case '/meet/v1/unsubscribe':
        this.respondJson(response, 200, {});
        return;
      case '/meet/v1/answer':
      case '/meet/v1/layers':
      case '/meet/v1/state':
      case '/meet/v1/usage':
      case '/meet/v1/chat':
      case '/meet/v1/reaction':
      case '/meet/v1/leave':
        this.respondJson(response, 200, {});
        return;
      case '/meet/v1/host/mute':
      case '/meet/v1/host/remove':
      case '/meet/v1/host/end':
      case '/meet/v1/host/lock':
      case '/meet/v1/host/chat':
      case '/meet/v1/host/recording':
      case '/meet/v1/host/admit':
      case '/meet/v1/host/deny':
      case '/meet/v1/host/role':
        this.respondJson(response, 204, undefined);
        return;
      default:
        this.respondJson(response, 404, { error: { code: 'ended', message: 'No such operation.' } });
    }
  }

  private sessionResponse(): Record<string, unknown> {
    return {
      participantId: this.participantId,
      role: this.role,
      iceServers: this.iceServers,
      policy: this.policy,
      snapshot: this.snapshot,
      eventsUrl: this.eventsUrl,
      heartbeatSeconds: this.heartbeatSeconds,
    };
  }

  private publishResponse(input: Record<string, unknown>): Record<string, unknown> {
    const tracks = Array.isArray(input.tracks) ? input.tracks as Array<{ mid?: unknown }> : [];
    const offer = typeof input.sdp === 'string' ? input.sdp : '';
    return {
      sdp: offer.startsWith('v=0\r\n') || offer.startsWith('v=0\n') ? answerSdp(offer) : 'published-answer',
      tracks: tracks.map((track) => {
        this.trackCounter += 1;
        return { mid: typeof track.mid === 'string' ? track.mid : '', trackId: `trk-${this.trackCounter}` };
      }),
    };
  }

  private subscribeResponse(input: Record<string, unknown>): Record<string, unknown> {
    const tracks = Array.isArray(input.tracks) ? input.tracks as Array<{ trackId?: unknown }> : [];
    return {
      sdp: 'subscribe-offer',
      tracks: tracks.map((track, index) => ({
        trackId: typeof track.trackId === 'string' ? track.trackId : '',
        mid: `mid-${index + 1}`,
      })),
    };
  }

  private handleSocket(ws: WsSocket): void {
    this.sockets.add(ws);
    let hello = false;
    ws.on('message', (data: unknown) => {
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        ws.close(4400, 'malformed');
        return;
      }
      this.receivedMessages.push(message);
      if (!hello) {
        if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'hello' &&
            (message as { token?: unknown }).token === this.token) {
          hello = true;
          this.hellos.push(this.token);
          this.readySockets.add(ws);
          this.resolveWaiters();
          return;
        }
        ws.close(4401, 'unauthorized');
        return;
      }
      if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'ping') {
        this.pings.push(Date.now());
        ws.send(JSON.stringify({ type: 'pong' }));
        this.resolvePingWaiters();
      }
    });
    ws.on('close', () => {
      this.sockets.delete(ws);
      this.readySockets.delete(ws);
    });
    ws.on('error', () => undefined);
  }

  private resolveWaiters(): void {
    const waiting = this.helloWaiters;
    this.helloWaiters = [];
    for (const waiter of waiting) {
      if (this.readySockets.size >= waiter.count) waiter.resolve();
      else this.helloWaiters.push(waiter);
    }
  }

  private resolvePingWaiters(): void {
    const waiting = this.pingWaiters;
    this.pingWaiters = [];
    for (const waiter of waiting) {
      if (this.pings.length >= waiter.count) waiter.resolve();
      else this.pingWaiters.push(waiter);
    }
  }

  private respondJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const payload = body === undefined ? '' : JSON.stringify(body);
    response.writeHead(status, {
      'Content-Type': 'application/json',
      ...headers,
    });
    response.end(payload);
  }
}

export { DEFAULT_POLICY as FAKE_MEETING_POLICY };
