// The recovery seam of a meeting session. The recovery task replaces
// createRecovery() in this file with event-socket reconnection, fresh
// snapshots, peer-connection replacement and terminal-path cleanup; the
// session and contract do not change.

import type { MeetingPublisher } from './publish.js';
import type { MeetingSubscriber } from './subscribe.js';
import type { MeetingError, MeetingLocalSnapshot, MeetingParticipantsView, MeetingPolicy, MeetingState } from './types.js';

export interface MeetingRecoveryContext {
  /** Re-opens the session through the signaling contract and restores state. */
  reconnect(): Promise<void>;
  /** Ends the session from the client side with an error. */
  end(error: MeetingError): void;
  readonly publisher: MeetingPublisher;
  readonly subscriber: MeetingSubscriber;
  getState(): MeetingState;
  getLocal(): MeetingLocalSnapshot;
  getPolicy(): MeetingPolicy;
  getView(): MeetingParticipantsView;
}

export interface MeetingRecovery {
  onDisconnected(info: { code: number; reason: string }): void;
  onConnected(): void;
  destroy(): void;
}

/** The seam implementation until the recovery task replaces it. */
export function createRecovery(context: MeetingRecoveryContext): MeetingRecovery {
  void context;
  return {
    onDisconnected: () => undefined,
    onConnected: () => undefined,
    destroy: () => undefined,
  };
}
