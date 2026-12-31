// The recovery implementation of a meeting session: reconnects after an
// event-socket loss with exponential backoff, replaces the failed publish and
// receive connections through the fresh session snapshot, restores active
// publications without duplicates, applies forced mute/camera/screen state
// locally, and treats removed, ended, unauthorized and blocked answers as
// terminal with the error exposed.

import { reportUncaught } from '../emitter.js';
import type { MeetingPublisher } from './publish.js';
import type { MeetingSubscriber } from './subscribe.js';
import { MeetingError, MeetingState } from './types.js';
import type {
  MeetingErrorCode,
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingPolicy,
} from './types.js';

/** The delay before the first reconnect attempt, so a page that is going away stops it first. */
export const RECOVERY_FIRST_DELAY_MS = 250;
/** The delay before the first retry after a reconnect attempt fails. */
export const RECOVERY_BASE_DELAY_MS = 500;
/** The longest delay between reconnect attempts. */
export const RECOVERY_MAX_DELAY_MS = 10_000;

const TERMINAL_CODES: ReadonlySet<MeetingErrorCode> = new Set([
  'removed',
  'ended',
  'unauthorized',
  'room_full',
  'locked',
  'budget_blocked',
  'not_allowed',
  'not_configured',
]);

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
  /** Holds back reconnect attempts while it is not yet certain that the page is going. */
  suspend(): void;
  /** Lets held-back attempts continue when the page turns out to stay. */
  resume(): void;
  destroy(): void;
}

function asMeetingError(error: unknown): MeetingError {
  if (error instanceof MeetingError) return error;
  const message = error instanceof Error && error.message !== '' ? error.message : 'The meeting could not be reconnected.';
  return new MeetingError('unavailable', message, undefined, { cause: error });
}

class RecoveryController implements MeetingRecovery {
  private readonly context: MeetingRecoveryContext;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private attempting = false;
  private pending = false;
  private destroyed = false;
  private finished = false;
  private suspended = false;

  constructor(context: MeetingRecoveryContext) {
    this.context = context;
  }

  onDisconnected(info: { code: number; reason: string }): void {
    void info;
    if (this.inactive()) return;
    this.pending = true;
    if (!this.attempting && this.timer === undefined) {
      this.schedule(RECOVERY_FIRST_DELAY_MS);
    }
  }

  onConnected(): void {
    // Session.reconnect calls this before restoring the media; the backoff resets
    // only after the whole attempt, including restore and forced-state sync, succeeds.
  }

  destroy(): void {
    this.destroyed = true;
    this.pending = false;
    this.clearTimer();
  }

  suspend(): void {
    if (this.inactive()) return;
    this.suspended = true;
    if (this.timer !== undefined) {
      this.clearTimer();
      this.pending = true;
    }
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    if (!this.inactive() && this.pending && !this.attempting && this.timer === undefined) {
      this.schedule(RECOVERY_FIRST_DELAY_MS);
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(delay: number): void {
    if (this.destroyed || this.finished) return;
    this.clearTimer();
    if (this.suspended) {
      // Keep the attempt alive for when the hold is released.
      this.pending = true;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runAttempt();
    }, delay);
  }

  private inactive(): boolean {
    return this.destroyed || this.finished;
  }

  private async runAttempt(): Promise<void> {
    if (this.inactive() || this.attempting) return;
    this.pending = false;
    this.attempting = true;
    const failure = await this.tryRestore();
    this.attempting = false;
    if (this.inactive()) return;
    if (failure !== undefined) {
      this.failed(failure);
      return;
    }
    this.attempt = 0;
    if (this.pending && !this.suspended) {
      this.pending = false;
      void this.runAttempt();
    }
  }

  private async tryRestore(): Promise<unknown> {
    try {
      this.context.subscriber.reset();
      await this.context.reconnect();
      if (this.inactive()) return undefined;
      const restored = await this.context.publisher.restore();
      if (this.inactive()) return undefined;
      if (restored.status !== 'ok') {
        return new MeetingError('unavailable', restored.reason ?? 'The meeting media could not be restored.', undefined, {
          cause: restored.originalError,
        });
      }
      await this.applyForcedState();
      return undefined;
    } catch (error) {
      return error;
    }
  }

  private failed(error: unknown): void {
    const failure = asMeetingError(error);
    if (TERMINAL_CODES.has(failure.code)) {
      this.finished = true;
      this.clearTimer();
      try {
        this.context.end(failure);
      } catch (thrown) {
        reportUncaught(thrown);
      }
      return;
    }
    const delay = Math.min(RECOVERY_MAX_DELAY_MS, RECOVERY_BASE_DELAY_MS * 2 ** this.attempt);
    this.attempt += 1;
    this.schedule(delay);
  }

  private async applyForcedState(): Promise<void> {
    const local = this.context.getLocal();
    if (local.micMuted) {
      await this.context.publisher.setMicrophoneEnabled(false);
    }
    if (local.cameraOff) {
      await this.context.publisher.stopVideo();
    }
    if (!local.sharingScreen) {
      await this.context.publisher.stopScreenShare();
    }
  }
}

/** Builds the recovery controller used by a meeting session. */
export function createRecovery(context: MeetingRecoveryContext): MeetingRecovery {
  return new RecoveryController(context);
}
