// A transport with no network, for driving a Device and its Calls through
// every transition. The tests tell it what happened on "the wire"; the SDK
// under test decides what that means.

import { setImmediate, setTimeout as nextTimer } from 'node:timers/promises';
import { expect, vi } from 'vitest';
import type { Call } from '../../src/call';
import { Emitter } from '../../src/emitter';
import { voiceMLError } from '../../src/errors';
import type {
  Transport,
  TransportCall,
  TransportCallEnd,
  TransportCallEvents,
  TransportEvents,
} from '../../src/transport';
import type { AcceptOptions, CallDirection, CallMessage, CallerInfo, Codec, FeedbackIssue, FeedbackScoreInput, RejectOptions } from '../../src/types';

export class FakeTransportCall extends Emitter<TransportCallEvents> implements TransportCall {
  parameters: Record<string, string> = {};
  customParameters = new Map<string, string>();
  codec: Codec | undefined;
  callerInfo: CallerInfo | null = null;
  outboundConnectionId: string | undefined;

  // What the SDK asked of this call.
  accepted = 0;
  options: AcceptOptions | undefined;
  rejected = 0;
  rejectOptions: RejectOptions | undefined;
  ignored = 0;
  disconnected = 0;
  muted = false;
  digits: string[] = [];
  messages: CallMessage[] = [];
  feedback: Array<{ score: FeedbackScoreInput | null; issue: FeedbackIssue | null | undefined }> = [];

  // What the tests make go wrong.
  acceptError: unknown;
  sendError: unknown;
  feedbackError: unknown;
  videoError: unknown;

  // Camera tracks the meeting controls handed to this call.
  readonly videoStarts: MediaStreamTrack[] = [];
  readonly videoStops: MediaStreamTrack[] = [];

  // What the call captures or receives, when a test supplies it.
  localStream: MediaStream | undefined;
  remoteStream: MediaStream | undefined;

  constructor(parameters: Record<string, string> = {}, custom: Record<string, string> = {}) {
    super();
    this.parameters = { ...parameters };
    this.customParameters = new Map(Object.entries(custom));
  }

  async accept(options?: AcceptOptions): Promise<void> {
    this.options = options;
    this.accepted += 1;
    if (this.acceptError !== undefined) {
      throw this.acceptError;
    }
  }

  reject(options?: RejectOptions): void {
    this.rejected += 1;
    this.rejectOptions = options;
  }

  ignore(): void {
    this.ignored += 1;
  }

  disconnect(): void {
    this.disconnected += 1;
  }

  mute(shouldMute = true): void {
    this.muted = shouldMute;
  }

  isMuted(): boolean {
    return this.muted;
  }

  async sendDigits(digits: string): Promise<void> {
    if (this.sendError !== undefined) {
      throw this.sendError;
    }

    this.digits.push(digits);
  }

  private held = false;

  async hold(onHold = true): Promise<void> {
    if (this.sendError !== undefined) {
      throw this.sendError;
    }

    this.held = onHold;
  }

  isOnHold(): boolean {
    return this.held;
  }

  async sendMessage(message: CallMessage): Promise<void> {
    if (this.sendError !== undefined) {
      throw this.sendError;
    }

    this.messages.push(message);
  }

  async postFeedback(score: FeedbackScoreInput | null, issue: FeedbackIssue | null | undefined, _direction: CallDirection): Promise<void> {
    this.feedback.push({ score, issue });
    if (this.feedbackError !== undefined) {
      throw this.feedbackError;
    }
  }

  getLocalStream(): MediaStream | undefined {
    return this.localStream;
  }

  getRemoteStream(): MediaStream | undefined {
    return this.remoteStream;
  }

  async startVideo(track: MediaStreamTrack): Promise<void> {
    this.videoStarts.push(track);
    if (this.videoError !== undefined) {
      throw this.videoError;
    }
    this.localStream?.addTrack(track);
  }

  async stopVideo(track: MediaStreamTrack): Promise<void> {
    this.videoStops.push(track);
    if (this.videoError !== undefined) {
      throw this.videoError;
    }
    this.localStream?.removeTrack(track);
  }

  // --- what the far side did ---

  ring(hasEarlyMedia = false): void {
    this.emit('ringing', hasEarlyMedia);
  }

  answer(): void {
    // The platform takes the call as it answers: an outgoing call has no
    // CallSid until then.
    this.parameters.CallSid ??= 'CA44444444444444444444444444444444';
    this.emit('open');
  }

  end(end: TransportCallEnd): void {
    this.emit('closed', end);
  }

  hangUp(error?: ReturnType<typeof voiceMLError>, localMediaFailure?: boolean): void {
    this.emit(
      'closed',
      localMediaFailure ? { cause: 'hangup', error, localMediaFailure: true } : { cause: 'hangup', error },
    );
  }

  cancel(): void {
    this.emit('closed', { cause: 'cancel' });
  }

  fail(code: number, message?: string): void {
    this.emit('error', voiceMLError(code, message));
  }

  reconnect(): void {
    this.emit('reconnecting', voiceMLError(53405));
    this.emit('reconnected');
  }
}

export class FakeTransport extends Emitter<TransportEvents> implements Transport {
  token = '';
  edge: string | null = null;
  home: string | null = null;
  calls: FakeTransportCall[] = [];
  registered = false;
  suspended = false;
  destroyed = false;
  registerError: unknown;
  unregisterError: unknown;
  // Set by the tests: updateToken() throws, as when the token cannot be read.
  tokenUpdateError: unknown;
  // Set by the tests: the registration completes without the transport
  // announcing it, which the transport is not to do.
  silentRegistration = false;
  // Set by the tests: a transport that does not raise `connected`.
  reportsConnection = true;

  private gate: Promise<void> | undefined;

  updateToken(token: string): void {
    if (this.tokenUpdateError !== undefined) {
      throw this.tokenUpdateError;
    }

    this.token = token;
  }

  async register(): Promise<void> {
    if (this.gate) {
      await this.gate;
    }

    if (this.registerError !== undefined) {
      throw this.registerError;
    }

    this.registered = true;

    if (this.reportsConnection) {
      this.emit('connected');
    }
    if (!this.silentRegistration) {
      this.emit('registered');
    }
  }

  suspend(): void {
    this.suspended = true;
    if (this.registered) {
      this.emit('unregistered');
    }
  }

  resume(): boolean {
    this.suspended = false;
    return this.registered;
  }

  async unregister(): Promise<void> {
    if (this.unregisterError !== undefined) {
      throw this.unregisterError;
    }

    this.registered = false;
    this.emit('unregistered');
  }

  connect(params: Record<string, string>, options?: AcceptOptions): FakeTransportCall | Promise<FakeTransportCall> {
    const call = new FakeTransportCall({}, params);
    call.options = options;

    this.calls.push(call);
    if (!this.registered && this.reportsConnection) {
      this.emit('connected');
    }

    return call;
  }

  destroy(): void {
    this.destroyed = true;
  }

  // --- what the platform did ---

  // Holds the next registration open until the returned function is called.
  holdRegistration(): () => void {
    let release = (): void => undefined;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    return release;
  }

  goOffline(): void {
    this.registered = false;
    this.emit('unregistered');
  }

  refuse(code: number, message?: string): void {
    this.emit('error', voiceMLError(code, message));
  }

  deliver(parameters: Record<string, string> = {}, custom: Record<string, string> = {}): FakeTransportCall {
    const call = new FakeTransportCall(parameters, custom);

    this.calls.push(call);
    this.emit('incoming', call);

    return call;
  }
}

/**
 * A token that expires at exp, for identity: the shape of a real one, with
 * no signature to check.
 */
export function tokenExpiringAt(exp: number, identity = 'alice', account = 'AC11111111111111111111111111111111'): string {
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    iss: 'SK22222222222222222222222222222222',
    sub: account,
    exp,
    grants: { identity, voice: { incoming: { allow: true } } },
  };
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

  return `${part(header)}.${part(payload)}.signature`;
}

/**
 * Records every event it is hooked to: each with its arguments, by name,
 * and all of them in the order they were raised.
 */
export function recorder(): {
  log: Record<string, unknown[][]>;
  sequence: string[];
  on: (event: string, ...args: unknown[]) => void;
} {
  const log: Record<string, unknown[][]> = {};
  const sequence: string[] = [];

  return {
    log,
    sequence,
    on: (event, ...args) => {
      sequence.push(event);
      (log[event] ??= []).push(args);
    },
  };
}

// Some transport errors are deliberately delivered on the next timer turn.
export async function settled(): Promise<void> {
  await nextTimer(0);
}

/** Drain pending promises and the timer turn that exposes an early call event. */
export async function flushMicrotasks(): Promise<void> {
  await setImmediate();
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await nextTimer(0);
  }
}

export async function waitForOpen(call: Call): Promise<void> {
  await flushMicrotasks();
  await vi.waitFor(() => expect(call.status()).toBe('open'), { interval: 1 });
}
