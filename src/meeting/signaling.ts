// The signaling client of voiceml-meeting/v1: authenticated JSON POSTs for
// every operation in section 5 of the specification, and the event WebSocket
// whose first message is the participant token (never a query parameter).

import { InvalidArgumentError, InvalidStateError } from '../errors.js';
import { VERSION } from '../version.js';
import {
  isMeetingErrorCode,
  MEETING_PROTOCOL,
  MeetingError,
  type MeetingAnswerRequest,
  type MeetingChatRequest,
  type MeetingClientCapabilities,
  type MeetingClientInfo,
  type MeetingErrorCode,
  type MeetingLayersRequest,
  type MeetingPublishRequest,
  type MeetingPublishResponse,
  type MeetingReactionRequest,
  type MeetingRole,
  type MeetingServerEvent,
  type MeetingSessionRequest,
  type MeetingSessionResponse,
  type MeetingStateRequest,
  type MeetingSubscribeRequest,
  type MeetingSubscribeResponse,
  type MeetingUnpublishRequest,
  type MeetingUnpublishResponse,
  type MeetingUnsubscribeRequest,
  type MeetingUnsubscribeResponse,
  type MeetingUsageRequest,
} from './types.js';

const DEFAULT_CLIENT: MeetingClientInfo = { name: '@voicetel.com/voiceml-rtc', version: VERSION };
const ROLES: readonly MeetingRole[] = ['host', 'member', 'guest', 'phone'];

/** The maximum time one meeting signaling request may take. */
export const MEETING_REQUEST_TIMEOUT_MS = 10_000;
/** The shorter bound on the leave request so closing a session never hangs. */
export const MEETING_LEAVE_TIMEOUT_MS = 2_000;
/** The maximum time opening the event socket may take. */
export const MEETING_EVENT_OPEN_TIMEOUT_MS = 10_000;
/** The message of a signaling request that exceeded its deadline. */
export const MEETING_REQUEST_TIMEOUT_MESSAGE = 'The meeting service did not answer in time.';

interface MeetingRequestOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/** The implementation seams `Meeting.connect()` lets a non-browser host pass. */
export interface MeetingSignalingOptions {
  url: string;
  token: string;
  fetch?: typeof fetch | undefined;
  webSocket?: typeof WebSocket | undefined;
  capabilities?: MeetingClientCapabilities | undefined;
}

/** Normalizes and checks the base URL the session operations are called on. */
export function normalizeMeetingUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new InvalidArgumentError('Meeting URL must be an absolute http or https URL.');
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' ||
      parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new InvalidArgumentError('Meeting URL must be an http or https origin with no credentials, query or fragment.');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** Resolves the events URL of the session response; ws or http URLs become ws/wss. */
export function resolveMeetingEventsUrl(baseUrl: string, eventsUrl: string): string {
  if (eventsUrl.trim() === '') {
    throw new MeetingError('unavailable', 'The meeting service did not return an events URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(eventsUrl, `${baseUrl}/`);
  } catch (error) {
    throw new MeetingError('unavailable', 'The meeting service returned an invalid events URL.', undefined, { cause: error });
  }
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new MeetingError('unavailable', 'The meeting events URL must use ws, wss, http or https.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new MeetingError('unavailable', 'The meeting events URL must not carry credentials.');
  }
  return parsed.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCodeForStatus(status: number): MeetingErrorCode {
  if (status === 401) return 'unauthorized';
  if (403 === status) return 'not_allowed';
  if (status === 404) return 'ended';
  if (status === 409) return 'conflict';
  if (status === 423) return 'locked';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'unavailable';
  return 'unavailable';
}

function parseErrorBody(status: number, text: string): MeetingError {
  let code = errorCodeForStatus(status);
  let message = `The meeting service answered HTTP ${status}.`;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && isRecord(parsed.error)) {
      if (isMeetingErrorCode(parsed.error.code)) {
        code = parsed.error.code;
      }
      if (typeof parsed.error.message === 'string' && parsed.error.message !== '') {
        message = parsed.error.message;
      }
    }
  } catch {
    // Not JSON: use the status code's stable code and message.
  }
  return new MeetingError(code, message, status);
}

function parseJsonBody(status: number, text: string): unknown {
  if (text.trim() === '') {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new MeetingError('unavailable', 'The meeting service returned an invalid JSON response.', status, { cause: error });
  }
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new MeetingError('unavailable', `The meeting service returned an invalid ${what}.`);
  }
  return value;
}

function validatePolicy(raw: unknown): void {
  const policy = record(raw, 'session policy');
  if (!isRecord(policy.camera) || !isRecord(policy.screen) || !isRecord(policy.microphone) ||
      !isRecord(policy.maxHighLayers) || typeof policy.budgetMode !== 'string') {
    throw new MeetingError('unavailable', 'The meeting service returned an invalid session policy.');
  }
}

function validateRole(raw: unknown): MeetingRole {
  if (typeof raw === 'string' && (ROLES as readonly string[]).includes(raw)) {
    return raw as MeetingRole;
  }
  throw new MeetingError('unavailable', 'The meeting service returned an invalid participant role.');
}

function hasSessionFields(response: Record<string, unknown>): boolean {
  const heartbeat = response.heartbeatSeconds;
  return typeof response.participantId === 'string' && response.participantId !== '' &&
    Array.isArray(response.iceServers) && typeof response.eventsUrl === 'string' &&
    typeof heartbeat === 'number' && Number.isFinite(heartbeat) && heartbeat >= 0;
}

function validateSessionResponse(raw: unknown): MeetingSessionResponse {
  const response = record(raw, 'session response');
  if (!hasSessionFields(response)) {
    throw new MeetingError('unavailable', 'The meeting service returned an incomplete session response.');
  }
  validateRole(response.role);
  validatePolicy(response.policy);
  const snapshot = record(response.snapshot, 'session snapshot');
  if (!Array.isArray(snapshot.participants) || !Array.isArray(snapshot.tracks)) {
    throw new MeetingError('unavailable', 'The meeting service returned an invalid session snapshot.');
  }
  return response as unknown as MeetingSessionResponse;
}

const SERVER_EVENT_TYPES = new Set([
  'snapshot', 'participant.joined', 'participant.updated', 'participant.left',
  'track.published', 'track.unpublished', 'speaker', 'chat', 'reaction', 'hand',
  'recording', 'mode', 'muted', 'removed', 'ended', 'notice', 'lobby',
]);

function validLobbyEntry(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string' && typeof value.displayName === 'string' &&
    (value.kind === 'guest' || value.kind === 'phone');
}

function validServerEventData(type: string, data: Record<string, unknown>): boolean {
  if (type === 'notice') {
    return typeof data.code === 'string' && typeof data.message === 'string';
  }
  if (type === 'lobby') {
    return Array.isArray(data.waiting) && data.waiting.every(validLobbyEntry);
  }
  return true;
}

/** Validates one event frame; unknown types and malformed frames are ignored. */
export function parseMeetingServerEvent(raw: unknown): MeetingServerEvent | null {
  if (!isRecord(raw) || typeof raw.type !== 'string' || !SERVER_EVENT_TYPES.has(raw.type)) {
    return null;
  }
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0 || !isRecord(raw.data)) {
    return null;
  }
  if (!validServerEventData(raw.type, raw.data)) {
    return null;
  }
  return raw as unknown as MeetingServerEvent;
}

/** The operation methods of the voiceml-meeting/v1 contract. */
export class MeetingSignaling {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly capabilities: MeetingClientCapabilities;
  private readonly pending = new Set<(error: MeetingError) => void>();

  constructor(options: MeetingSignalingOptions) {
    this.baseUrl = normalizeMeetingUrl(options.url);
    this.token = options.token.trim();
    if (this.token === '') {
      throw new InvalidArgumentError('Meeting token must not be empty.');
    }
    const fetchImpl = options.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
    if (typeof fetchImpl !== 'function') {
      throw new InvalidStateError('This environment does not provide fetch.');
    }
    this.fetchImpl = fetchImpl;
    this.capabilities = options.capabilities ?? { audio: false, video: false, screenShare: false, recorder: false };
  }

  /** `POST /meet/v1/session`. */
  async createSession(): Promise<MeetingSessionResponse> {
    const request: MeetingSessionRequest = {
      protocol: MEETING_PROTOCOL,
      client: DEFAULT_CLIENT,
      capabilities: { ...this.capabilities },
    };
    const raw = await this.request('/session', request);
    return validateSessionResponse(raw);
  }

  async publish(request: MeetingPublishRequest, signal?: AbortSignal): Promise<MeetingPublishResponse> {
    return (await this.request('/publish', request, { signal })) as MeetingPublishResponse;
  }

  async unpublish(request: MeetingUnpublishRequest, signal?: AbortSignal): Promise<MeetingUnpublishResponse> {
    return (await this.request('/unpublish', request, { signal })) as MeetingUnpublishResponse;
  }

  async subscribe(request: MeetingSubscribeRequest, signal?: AbortSignal): Promise<MeetingSubscribeResponse> {
    return (await this.request('/subscribe', request, { signal })) as MeetingSubscribeResponse;
  }

  async answer(request: MeetingAnswerRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/answer', request, { signal });
  }

  async layers(request: MeetingLayersRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/layers', request, { signal });
  }

  async unsubscribe(request: MeetingUnsubscribeRequest, signal?: AbortSignal): Promise<MeetingUnsubscribeResponse> {
    return (await this.request('/unsubscribe', request, { signal })) as MeetingUnsubscribeResponse;
  }

  async state(request: MeetingStateRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/state', request, { signal });
  }

  async usage(request: MeetingUsageRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/usage', request, { signal });
  }

  async chat(request: MeetingChatRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/chat', request, { signal });
  }

  async reaction(request: MeetingReactionRequest, signal?: AbortSignal): Promise<void> {
    await this.request('/reaction', request, { signal });
  }

  async leave(): Promise<void> {
    await this.request('/leave', {}, { timeoutMs: MEETING_LEAVE_TIMEOUT_MS });
  }

  /** Aborts every request still waiting on the service, closing its timer. */
  cancelPending(): void {
    const error = new MeetingError('unavailable', 'The meeting session was closed.');
    for (const cancel of [...this.pending]) {
      cancel(error);
    }
  }

  private async request(path: string, body: unknown, options: MeetingRequestOptions = {}): Promise<unknown> {
    const url = `${this.baseUrl}/meet/v1${path}`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let rejectDeadline!: (error: MeetingError) => void;
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject;
    });
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      this.pending.delete(cancel);
    };
    const cancel = (error: MeetingError): void => {
      if (done) return;
      done = true;
      cleanup();
      rejectDeadline(error);
      controller.abort();
    };
    const onAbort = (): void => {
      cancel(new MeetingError('unavailable', 'The meeting request was cancelled.'));
    };
    this.pending.add(cancel);
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (!done) {
      timer = setTimeout(() => {
        cancel(new MeetingError('unavailable', MEETING_REQUEST_TIMEOUT_MESSAGE));
      }, options.timeoutMs ?? MEETING_REQUEST_TIMEOUT_MS);
    }

    const exchange = async (): Promise<unknown> => {
      if (done) {
        throw new MeetingError('unavailable', 'The meeting request was cancelled.');
      }
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        throw new MeetingError('unavailable', 'The meeting service could not be reached.', undefined, { cause: error });
      }
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw new MeetingError('unavailable', 'The meeting service response could not be read.', response.status, { cause: error });
      }
      if (!response.ok) {
        throw parseErrorBody(response.status, text);
      }
      return parseJsonBody(response.status, text);
    };

    try {
      return await Promise.race([exchange(), deadline]);
    } finally {
      done = true;
      cleanup();
    }
  }
}

/** What the event connection reports to the session. */
export interface MeetingEventHandlers {
  onEvent(event: MeetingServerEvent): void;
  onProtocolError(error: MeetingError): void;
  onClose(info: { code: number; reason: string }): void;
}

export interface MeetingEventConnectionOptions extends MeetingEventHandlers {
  url: string;
  token: string;
  heartbeatSeconds: number;
  webSocket?: typeof WebSocket | undefined;
}

/** The event socket: hello first, ordered frames, heartbeats, clean close. */
export class MeetingEventConnection {
  private readonly options: MeetingEventConnectionOptions;
  private readonly socket: WebSocket;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private closedByUs = false;
  private closed = false;

  constructor(options: MeetingEventConnectionOptions) {
    this.options = options;
    const WebSocketImpl = options.webSocket ?? globalThis.WebSocket;
    if (typeof WebSocketImpl !== 'function') {
      throw new InvalidStateError('This environment does not provide WebSocket.');
    }
    try {
      this.socket = new WebSocketImpl(options.url);
    } catch (error) {
      throw new MeetingError('unavailable', 'The meeting event connection could not be opened.', undefined, { cause: error });
    }
  }

  /** Opens the socket, sends the hello frame and starts the heartbeat. */
  open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      const fail = (error: MeetingError): void => {
        if (!settled) {
          settled = true;
          clearTimer();
          reject(error);
        }
      };
      const succeed = (): void => {
        if (!settled) {
          settled = true;
          clearTimer();
          resolve();
        }
      };
      timer = setTimeout(() => {
        this.closedByUs = true;
        this.stopHeartbeat();
        fail(new MeetingError('unavailable', 'The meeting event connection did not open in time.'));
        try {
          this.socket.close();
        } catch {
          // The socket was already closing or closed.
        }
      }, MEETING_EVENT_OPEN_TIMEOUT_MS);
      this.socket.addEventListener('open', () => {
        if (this.closedByUs) {
          return;
        }
        try {
          this.socket.send(JSON.stringify({ type: 'hello', token: this.options.token }));
        } catch (error) {
          fail(new MeetingError('unavailable', 'The meeting event hello frame could not be sent.', undefined, { cause: error }));
          return;
        }
        this.startHeartbeat();
        succeed();
      });
      this.socket.addEventListener('message', (event) => {
        this.onMessage((event as MessageEvent).data);
      });
      this.socket.addEventListener('error', () => {
        fail(new MeetingError('unavailable', 'The meeting event connection could not be opened.'));
      });
      this.socket.addEventListener('close', (event) => {
        const info = event as CloseEvent;
        clearTimer();
        this.handleClose(info.code, info.reason, fail, settled);
      });
    });
  }

  /** Closes the socket from this side; no reconnect is reported. */
  close(): void {
    if (this.closedByUs) {
      return;
    }
    this.closedByUs = true;
    this.stopHeartbeat();
    try {
      this.socket.close(1000, 'left');
    } catch {
      // The socket was already closing or closed.
    }
  }

  private handleClose(code: number, reason: string, fail: (error: MeetingError) => void, settled: boolean): void {
    this.closed = true;
    this.stopHeartbeat();
    if (!settled) {
      // Closed from this side before it opened (a leave or destroy during a
      // reconnect): reject, so the awaiting open() never hangs.
      fail(this.closedByUs
        ? new MeetingError('unavailable', 'The meeting event connection was closed before it opened.')
        : new MeetingError('unavailable', reason === '' ? 'The meeting event connection closed.' : reason));
      return;
    }
    if (!this.closedByUs) {
      this.options.onClose({ code, reason });
    }
  }

  private onMessage(data: unknown): void {
    if (this.closed || this.closedByUs) {
      return;
    }
    if (typeof data !== 'string') {
      this.options.onProtocolError(new MeetingError('unavailable', 'The meeting service sent a non-text event.'));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      this.options.onProtocolError(new MeetingError('unavailable', 'The meeting service sent a malformed event.', undefined, { cause: error }));
      return;
    }
    if (isRecord(parsed) && parsed.type === 'pong') {
      return;
    }
    const event = parseMeetingServerEvent(parsed);
    if (event === null) {
      this.options.onProtocolError(new MeetingError('unavailable', 'The meeting service sent an invalid event.'));
      return;
    }
    this.options.onEvent(event);
  }

  private startHeartbeat(): void {
    const seconds = this.options.heartbeatSeconds;
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    const every = Math.max(1, Math.round(seconds * 1000));
    this.heartbeat = setInterval(() => {
      if (this.closed || this.closedByUs || this.socket.readyState !== 1) {
        return;
      }
      try {
        this.socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        // A failed ping is followed by the socket's close event.
      }
    }, every);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }
}
