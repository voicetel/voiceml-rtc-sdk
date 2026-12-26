// The receiving seam of a meeting session. The subscribe task replaces
// createSubscriber() in this file with track subscriptions, layers, speaking
// detection and usage reporting; the session and contract do not change.

import type {
  MeetingActionResult,
  MeetingAnswerRequest,
  MeetingIceServer,
  MeetingBudgetMode,
  MeetingLayer,
  MeetingLocalSnapshot,
  MeetingLayersRequest,
  MeetingParticipantsView,
  MeetingPolicy,
  MeetingStateRequest,
  MeetingSubscribeRequest,
  MeetingSubscribeResponse,
  MeetingTrack,
  MeetingUnsubscribeRequest,
  MeetingUnsubscribeResponse,
  MeetingUsageRequest,
} from './types.js';

export interface MeetingSubscribeSignaling {
  subscribe(request: MeetingSubscribeRequest): Promise<MeetingSubscribeResponse>;
  answer(request: MeetingAnswerRequest): Promise<void>;
  layers(request: MeetingLayersRequest): Promise<void>;
  unsubscribe(request: MeetingUnsubscribeRequest): Promise<MeetingUnsubscribeResponse>;
  usage(request: MeetingUsageRequest): Promise<void>;
  state(request: MeetingStateRequest): Promise<void>;
}

export interface MeetingSubscribeContext {
  signaling: MeetingSubscribeSignaling;
  policy: MeetingPolicy;
  readonly iceServers: readonly MeetingIceServer[];
  participantId: string;
  isClosed(): boolean;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  getLocalAudioTrack(): MediaStreamTrack | undefined;
}

export interface MeetingSubscriber {
  setLayer(trackId: string, layer: MeetingLayer): Promise<MeetingActionResult>;
  setOutputDevice(deviceId: string): Promise<MeetingActionResult>;
  onLocalAudioTrack(track: MediaStreamTrack | undefined): void;
  onPolicy(policy: MeetingPolicy): void;
  onMode(mode: MeetingBudgetMode): void;
  onTrackPublished(track: MeetingTrack): void;
  onTrackUnpublished(track: MeetingTrack): void;
  onSnapshot(view: MeetingParticipantsView): void;
  onTerminal(): void;
  destroy(): void;
}

function unsupported(): Promise<MeetingActionResult> {
  return Promise.resolve({
    status: 'unsupported',
    reason: 'Subscribing to meeting tracks is not available in this build.',
  });
}

/** The seam implementation until the receiving task replaces it. */
export function createSubscriber(context: MeetingSubscribeContext): MeetingSubscriber {
  void context;
  return {
    setLayer: unsupported,
    setOutputDevice: unsupported,
    onLocalAudioTrack: () => undefined,
    onPolicy: () => undefined,
    onMode: () => undefined,
    onTrackPublished: () => undefined,
    onTrackUnpublished: () => undefined,
    onSnapshot: () => undefined,
    onTerminal: () => undefined,
    destroy: () => undefined,
  };
}
