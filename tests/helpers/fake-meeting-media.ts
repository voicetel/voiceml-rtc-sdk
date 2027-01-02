// Fake capture and peer-connection objects for the meeting publishing tests.

export class FakeMediaTrack {
  enabled = true;
  readyState: 'live' | 'ended' = 'live';
  readonly stopCalls: number[] = [];
  /** The constraints asked of the track, and what the device answers them with. */
  readonly constraintCalls: MediaTrackConstraints[] = [];
  constraintReply: Promise<void> = Promise.resolve();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly settings: MediaTrackSettings;

  constructor(readonly kind: 'audio' | 'video', readonly id: string, settings: MediaTrackSettings = {}) {
    this.settings = { deviceId: id, ...settings };
  }

  getSettings(): MediaTrackSettings {
    return { ...this.settings };
  }

  applyConstraints(constraints: MediaTrackConstraints): Promise<void> {
    this.constraintCalls.push(constraints);
    return this.constraintReply;
  }

  stop(): void {
    this.stopCalls.push(Date.now());
    this.readyState = 'ended';
  }

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? new Set();
    list.add(listener);
    this.listeners.set(event, list);
  }

  removeEventListener(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  get stopCount(): number {
    return this.stopCalls.length;
  }

  get listenerCount(): number {
    let count = 0;
    for (const list of this.listeners.values()) count += list.size;
    return count;
  }

  /** Simulates the browser ending the track (unplugged device or screen-share Stop). */
  end(): void {
    this.readyState = 'ended';
    for (const listener of [...(this.listeners.get('ended') ?? [])]) {
      listener();
    }
  }
}

export class FakeMediaStream {
  constructor(readonly tracks: FakeMediaTrack[]) {}

  getTracks(): FakeMediaTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): FakeMediaTrack[] {
    return this.tracks.filter((track) => track.kind === 'audio');
  }

  getVideoTracks(): FakeMediaTrack[] {
    return this.tracks.filter((track) => track.kind === 'video');
  }
}

type Reply = FakeMediaStream | Error | Promise<FakeMediaStream>;

export interface DeviceEntry {
  deviceId: string;
  kind: MediaDeviceKind;
  label: string;
  groupId: string;
}

export class FakeMediaDevices {
  readonly calls: Array<{ method: 'getUserMedia' | 'getDisplayMedia'; constraints: unknown }> = [];
  readonly devices: DeviceEntry[] = [
    { deviceId: 'mic-default', kind: 'audioinput', label: 'Default mic', groupId: 'g1' },
    { deviceId: 'mic-2', kind: 'audioinput', label: 'USB mic', groupId: 'g2' },
    { deviceId: 'cam-1', kind: 'videoinput', label: 'Front camera', groupId: 'g3' },
    { deviceId: 'cam-2', kind: 'videoinput', label: 'Back camera', groupId: 'g4' },
    { deviceId: 'speaker-1', kind: 'audiooutput', label: 'Desk speaker', groupId: 'g5' },
  ];
  enumerateFailure: Error | undefined;
  private readonly audio: Reply[] = [];
  private readonly video: Reply[] = [];
  private readonly screen: Reply[] = [];
  private readonly changeListeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === 'devicechange') this.changeListeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === 'devicechange') this.changeListeners.delete(listener);
  }

  /** Fires a devicechange event on the fake MediaDevices. */
  changeDevices(): void {
    for (const listener of [...this.changeListeners]) listener();
  }

  get changeListenerCount(): number {
    return this.changeListeners.size;
  }

  queueAudio(...replies: Reply[]): this {
    this.audio.push(...replies);
    return this;
  }

  queueVideo(...replies: Reply[]): this {
    this.video.push(...replies);
    return this;
  }

  queueScreen(...replies: Reply[]): this {
    this.screen.push(...replies);
    return this;
  }

  async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    this.calls.push({ method: 'getUserMedia', constraints });
    const reply = constraints.video ? this.video.shift() : this.audio.shift();
    if (reply === undefined) throw Object.assign(new Error('no fake stream queued'), { name: 'NotFoundError' });
    if (reply instanceof Error) throw reply;
    return (await reply) as unknown as MediaStream;
  }

  async getDisplayMedia(constraints?: DisplayMediaStreamOptions): Promise<MediaStream> {
    this.calls.push({ method: 'getDisplayMedia', constraints });
    const reply = this.screen.shift();
    if (reply === undefined) throw Object.assign(new Error('no fake screen queued'), { name: 'NotFoundError' });
    if (reply instanceof Error) throw reply;
    return (await reply) as unknown as MediaStream;
  }

  async enumerateDevices(): Promise<MediaDeviceInfo[]> {
    if (this.enumerateFailure !== undefined) throw this.enumerateFailure;
    return this.devices as unknown as MediaDeviceInfo[];
  }
}

export class FakeSender {
  readonly replaceCalls: FakeMediaTrack[] = [];
  readonly replacedFrom: Array<FakeMediaTrack | null> = [];
  replaceFailure: Error | undefined;

  constructor(public track: FakeMediaTrack | null) {}

  async replaceTrack(track: FakeMediaTrack | null): Promise<void> {
    this.replaceCalls.push(track as FakeMediaTrack);
    this.replacedFrom.push(this.track);
    if (this.replaceFailure !== undefined) throw this.replaceFailure;
    this.track = track;
  }
}

export class FakeTransceiver {
  stopped = 0;
  removed = false;
  direction: RTCRtpTransceiverDirection = 'sendonly';
  readonly codecPreferencesCalls: RTCRtpCodec[][] = [];

  constructor(
    readonly mid: string,
    readonly sender: FakeSender,
    readonly init: RTCRtpTransceiverInit | undefined,
  ) {}

  setCodecPreferences(codecs: RTCRtpCodec[]): void {
    this.codecPreferencesCalls.push([...codecs]);
  }

  stop(): void {
    this.stopped += 1;
  }
}

export class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  static createdFailure: Error | undefined;
  static addTransceiverFailure: Error | undefined;
  /** Whether the fake transceiver exposes setCodecPreferences(), as current browsers do. */
  static supportsSetCodecPreferences = true;

  iceGatheringState: 'new' | 'gathering' | 'complete' = 'complete';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  remoteFailures = 0;
  createOfferFailure: Error | undefined;
  closed = false;
  closeCalls = 0;
  readonly transceivers: FakeTransceiver[] = [];
  readonly removedSenders: FakeSender[] = [];
  readonly offers: string[] = [];
  private midCounter = 0;

  constructor(readonly configuration: RTCConfiguration | undefined) {
    if (FakeRTCPeerConnection.createdFailure !== undefined) {
      throw FakeRTCPeerConnection.createdFailure;
    }
    FakeRTCPeerConnection.instances.push(this);
  }

  addTransceiver(track: FakeMediaTrack, init?: RTCRtpTransceiverInit): FakeTransceiver {
    if (FakeRTCPeerConnection.addTransceiverFailure !== undefined) {
      throw FakeRTCPeerConnection.addTransceiverFailure;
    }
    this.midCounter += 1;
    const transceiver = new FakeTransceiver(`mid-${this.midCounter}`, new FakeSender(track), init);
    if (!FakeRTCPeerConnection.supportsSetCodecPreferences) {
      (transceiver as unknown as { setCodecPreferences?: unknown }).setCodecPreferences = undefined;
    }
    this.transceivers.push(transceiver);
    return transceiver;
  }

  removeTrack(sender: FakeSender): void {
    this.removedSenders.push(sender);
    const transceiver = this.transceivers.find((item) => item.sender === sender);
    if (transceiver) transceiver.removed = true;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (this.createOfferFailure !== undefined) throw this.createOfferFailure;
    const sdp = `offer:${this.transceivers.filter((item) => !item.removed).map((item) => item.mid).join(',')}`;
    this.offers.push(sdp);
    return { type: 'offer', sdp };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    const offer = this.remoteDescription?.sdp ?? '';
    return { type: 'answer', sdp: `answer:${offer}` };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (this.remoteFailures > 0) {
      this.remoteFailures -= 1;
      throw new Error('remote description refused');
    }
    this.remoteDescription = description;
  }

  addEventListener(): void {
    // ICE gathering is complete immediately in the fake.
  }

  removeEventListener(): void {
    // No listener was kept.
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }

  static reset(): void {
    FakeRTCPeerConnection.instances = [];
    FakeRTCPeerConnection.createdFailure = undefined;
    FakeRTCPeerConnection.addTransceiverFailure = undefined;
    FakeRTCPeerConnection.supportsSetCodecPreferences = true;
  }
}

/**
 * A connection whose ICE gathering waits for the test after every local
 * description, as it does behind a slow relay: a reachable candidate, the
 * gathering event or the negotiation's five-second limit ends the wait.
 */
export class SlowGatheringConnection extends FakeRTCPeerConnection {
  private readonly gatheringListeners = new Set<() => void>();
  private readonly candidateListeners = new Set<(event: { candidate: { candidate: string } }) => void>();

  override async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    await super.setLocalDescription(description);
    this.iceGatheringState = 'gathering';
  }

  override addEventListener(type?: string, listener?: () => void): void {
    if (type === 'icegatheringstatechange' && listener !== undefined) this.gatheringListeners.add(listener);
    if (type === 'icecandidate' && listener !== undefined) this.candidateListeners.add(listener);
  }

  override removeEventListener(type?: string, listener?: () => void): void {
    if (type === 'icegatheringstatechange' && listener !== undefined) this.gatheringListeners.delete(listener);
    if (type === 'icecandidate' && listener !== undefined) this.candidateListeners.delete(listener);
  }

  get gatheringListenerCount(): number {
    return this.gatheringListeners.size + this.candidateListeners.size;
  }

  /** The browser's event for one candidate, while gathering goes on. */
  findCandidate(type: 'host' | 'srflx' | 'relay'): void {
    const candidate = `candidate:1 1 udp 1 192.0.2.1 50000 typ ${type} generation 0`;
    for (const listener of [...this.candidateListeners]) listener({ candidate: { candidate } });
  }

  /** The browser's event once every candidate is in. */
  completeGathering(): void {
    this.iceGatheringState = 'complete';
    for (const listener of [...this.gatheringListeners]) listener();
  }
}

/** A connection that names its state, as every current browser does. The test moves it. */
export class StatefulConnection extends FakeRTCPeerConnection {
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  private readonly stateListeners = new Set<() => void>();

  override addEventListener(type?: string, listener?: () => void): void {
    if (type === 'connectionstatechange' && listener !== undefined) this.stateListeners.add(listener);
  }

  override removeEventListener(type?: string, listener?: () => void): void {
    if (type === 'connectionstatechange' && listener !== undefined) this.stateListeners.delete(listener);
  }

  get watched(): boolean {
    return this.stateListeners.size > 0;
  }

  move(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    for (const listener of [...this.stateListeners]) listener();
  }
}
