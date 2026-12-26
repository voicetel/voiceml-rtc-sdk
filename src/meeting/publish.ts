// The publishing seam of a meeting session. The publishing task replaces
// createPublisher() in this file with microphone, simulcast camera and screen
// share capture; the session and the signaling contract do not change.

import type {
  MeetingActionResult,
  MeetingBudgetMode,
  MeetingIceServer,
  MeetingLocalPatch,
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingMutedEvent,
  MeetingPolicy,
  MeetingPublishRequest,
  MeetingPublishResponse,
  MeetingState,
  MeetingStateRequest,
  MeetingUnpublishRequest,
  MeetingUnpublishResponse,
} from './types.js';

export interface MeetingPublishSignaling {
  publish(request: MeetingPublishRequest): Promise<MeetingPublishResponse>;
  unpublish(request: MeetingUnpublishRequest): Promise<MeetingUnpublishResponse>;
  state(request: MeetingStateRequest): Promise<void>;
}

export interface MeetingPublishContext {
  signaling: MeetingPublishSignaling;
  policy: MeetingPolicy;
  readonly iceServers: readonly MeetingIceServer[];
  audio: boolean;
  video: boolean;
  participantId: string;
  getState(): MeetingState;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  onLocalPatch(patch: MeetingLocalPatch): void;
}

export interface MeetingPublisher {
  setMicrophoneEnabled(enabled: boolean): Promise<MeetingActionResult>;
  startVideo(): Promise<MeetingActionResult>;
  stopVideo(): Promise<MeetingActionResult>;
  startScreenShare(): Promise<MeetingActionResult>;
  stopScreenShare(): Promise<MeetingActionResult>;
  selectCamera(deviceId: string): Promise<MeetingActionResult>;
  selectMicrophone(deviceId: string): Promise<MeetingActionResult>;
  onPolicy(policy: MeetingPolicy): void;
  onMode(mode: MeetingBudgetMode): void;
  onMuted(event: MeetingMutedEvent): void;
  onTerminal(reason: 'left' | 'removed' | 'ended' | 'destroyed'): void;
  destroy(): void;
}

const UNSUPPORTED: MeetingActionResult = {
  status: 'unsupported',
  reason: 'Capturing meeting microphone, camera and screen share is not available in this build.',
};

function unsupported(): Promise<MeetingActionResult> {
  return Promise.resolve({ ...UNSUPPORTED });
}

/** The seam implementation until the publishing task replaces it. */
export function createPublisher(context: MeetingPublishContext): MeetingPublisher {
  void context;
  return {
    setMicrophoneEnabled: unsupported,
    startVideo: unsupported,
    stopVideo: unsupported,
    startScreenShare: unsupported,
    stopScreenShare: unsupported,
    selectCamera: unsupported,
    selectMicrophone: unsupported,
    onPolicy: () => undefined,
    onMode: () => undefined,
    onMuted: () => undefined,
    onTerminal: () => undefined,
    destroy: () => undefined,
  };
}
