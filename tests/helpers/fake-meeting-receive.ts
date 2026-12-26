// Fake receive-side RTCPeerConnection and stats report for the meeting
// subscribing tests.

import { FakeMediaStream, FakeMediaTrack } from './fake-meeting-media.js';

type TrackListener = (event: RTCTrackEvent) => void;

export class FakeStatsReport {
  constructor(private readonly entries: Array<[string, Record<string, unknown>]>) {}

  forEach(callback: (value: Record<string, unknown>, key: string, parent: unknown) => void): void {
    for (const [key, value] of this.entries) callback(value, key, this);
  }
}

export class FakeReceivePeerConnection {
  static instances: FakeReceivePeerConnection[] = [];
  static createdFailure: Error | undefined;
  static addEventListenerFailure: Error | undefined;

  iceGatheringState: 'new' | 'gathering' | 'complete' = 'complete';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  remoteFailure: Error | undefined;
  answerFailure: Error | undefined;
  statsFailure: Error | undefined;
  statsBytes = 0;
  statsCalls = 0;
  closed = false;
  closeCalls = 0;
  readonly config: RTCConfiguration | undefined;
  readonly trackListeners = new Set<TrackListener>();
  readonly offers: string[] = [];

  constructor(config: RTCConfiguration | undefined) {
    if (FakeReceivePeerConnection.createdFailure !== undefined) {
      throw FakeReceivePeerConnection.createdFailure;
    }
    this.config = config;
    FakeReceivePeerConnection.instances.push(this);
  }

  addEventListener(event: string, listener: TrackListener): void {
    if (FakeReceivePeerConnection.addEventListenerFailure !== undefined) {
      throw FakeReceivePeerConnection.addEventListenerFailure;
    }
    if (event === 'track') this.trackListeners.add(listener);
  }

  removeEventListener(event: string, listener: TrackListener): void {
    if (event === 'track') this.trackListeners.delete(listener);
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (this.remoteFailure !== undefined) throw this.remoteFailure;
    this.remoteDescription = description;
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    if (this.answerFailure !== undefined) throw this.answerFailure;
    const offer = this.remoteDescription?.sdp ?? '';
    return { type: 'answer', sdp: `answer:${offer}` };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }

  async getStats(): Promise<RTCStatsReport> {
    this.statsCalls += 1;
    if (this.statsFailure !== undefined) throw this.statsFailure;
    return new FakeStatsReport([
      ['in-audio', { type: 'inbound-rtp', kind: 'audio', bytesReceived: this.statsBytes }],
      ['in-video', { type: 'inbound-rtp', kind: 'video', bytesReceived: 0 }],
      ['out-audio', { type: 'outbound-rtp', kind: 'audio', bytesSent: 200 }],
      ['candidate', { type: 'candidate-pair', bytesReceived: 50 }],
    ]) as unknown as RTCStatsReport;
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }

  emitTrack(mid: string, track: FakeMediaTrack, stream?: FakeMediaStream): void {
    const event = {
      transceiver: { mid },
      track,
      streams: stream === undefined ? [] : [stream],
    } as unknown as RTCTrackEvent;
    for (const listener of [...this.trackListeners]) listener(event);
  }

  static reset(): void {
    FakeReceivePeerConnection.instances = [];
    FakeReceivePeerConnection.createdFailure = undefined;
    FakeReceivePeerConnection.addEventListenerFailure = undefined;
  }
}
