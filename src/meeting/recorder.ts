// The recorder seam of a meeting session. The recorder task replaces
// createRecorder() in this file with the in-browser mixer, canvas and
// MediaRecorder implementation; the session and contract do not change.

import { PublicEmitter } from '../emitter.js';
import type { MeetingPublisher } from './publish.js';
import type { MeetingSubscriber } from './subscribe.js';
import type {
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingRecorder,
  MeetingRecorderEvents,
  MeetingRecorderState,
} from './types.js';

export interface MeetingRecorderContext {
  participantId: string;
  isClosed(): boolean;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  readonly publisher: MeetingPublisher;
  readonly subscriber: MeetingSubscriber;
  onClose(listener: () => void): () => void;
}

class UnsupportedRecorder extends PublicEmitter<MeetingRecorderEvents> implements MeetingRecorder {
  readonly state: MeetingRecorderState = 'unsupported';
  readonly unsupportedReason = 'In-browser meeting recording is not available in this build.';

  async start(): Promise<void> {
    return undefined;
  }

  async stop(): Promise<void> {
    return undefined;
  }
}

/** The seam implementation until the recorder task replaces it. */
export function createRecorder(context: MeetingRecorderContext): MeetingRecorder {
  void context;
  return new UnsupportedRecorder();
}
