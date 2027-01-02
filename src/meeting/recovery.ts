// The recovery implementation of a meeting session: reconnects after an
// event-socket loss with exponential backoff, replaces the failed publish and
// receive connections through the fresh session snapshot, restores active
// publications without duplicates, and treats removed, ended, unauthorized and
// blocked answers as terminal with the error exposed.
//
// What is live after a restore is the publisher's to say: a host's mute or stop
// reaches it as an event, and it restores only what it still holds. Nothing is
// stopped here from recorded state, which would undo what the person asked for
// while the restore ran.

import { reportUncaught } from '../emitter.js';
import type { MeetingPublisher } from './publish.js';
import type { MeetingSubscriber } from './subscribe.js';
import { MeetingError, MeetingState } from './types.js';
import type {
  MeetingErrorCode,
  MeetingMediaDiagnostics,
  MeetingMediaFailure,
  MeetingMediaSide,
  MeetingParticipantsView,
  MeetingPolicy,
} from './types.js';

/** The delay before the first reconnect attempt, so a page that is going away stops it first. */
export const RECOVERY_FIRST_DELAY_MS = 250;
/** The delay before the first retry after a reconnect attempt fails. */
export const RECOVERY_BASE_DELAY_MS = 500;
/** The longest delay between reconnect attempts. */
export const RECOVERY_MAX_DELAY_MS = 10_000;
/** The delay before media that failed twice in a row is tried again. */
export const MEDIA_RETRY_BASE_DELAY_MS = 2_500;
/** The longest delay between attempts to bring the media up. */
export const MEDIA_RETRY_MAX_DELAY_MS = 30_000;

export type { MeetingMediaSide } from './types.js';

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
  /** Starts a reconnect because a media connection was lost. */
  renew(): void;
  /** Tells the application about a media failure. */
  report(error: MeetingError): void;
  readonly publisher: MeetingPublisher;
  readonly subscriber: MeetingSubscriber;
  getState(): MeetingState;
  getPolicy(): MeetingPolicy;
  getView(): MeetingParticipantsView;
}

export interface MeetingRecovery {
  onDisconnected(info: { code: number; reason: string }): void;
  onConnected(): void;
  onMediaConnected(side: MeetingMediaSide): void;
  /** A media connection failed or did not come up: the session is opened again to replace it. */
  onMediaLost(side: MeetingMediaSide, diagnostics?: Promise<MeetingMediaDiagnostics>): void;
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

function mediaFailure(side: MeetingMediaSide, details?: MeetingMediaDiagnostics): MeetingMediaFailure {
  if (details === undefined) {
    return {
      side,
      everConnected: false,
      connectionState: 'unknown',
      iceConnectionState: 'unknown',
      negotiationAgeMs: null,
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    };
  }
  return { side, ...details };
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
  private mediaTimer: ReturnType<typeof setTimeout> | undefined;
  /** Media made by the attempt under way was lost: it is replaced after the attempt. */
  private mediaPending = false;
  /** The losses of each side since it was last connected. */
  private readonly mediaLosses = new Map<MeetingMediaSide, number>();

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
    // only after the whole attempt, including the restore, succeeds.
  }

  onMediaConnected(side: MeetingMediaSide): void {
    this.mediaLosses.delete(side);
  }

  onMediaLost(side: MeetingMediaSide, diagnostics?: Promise<MeetingMediaDiagnostics>): void {
    if (this.inactive()) return;
    const before = this.lossesInARow();
    this.mediaLosses.set(side, (this.mediaLosses.get(side) ?? 0) + 1);
    if (this.lossesInARow() > before) this.reportMedia(side, before + 1, diagnostics);
    if (this.attempting) {
      this.mediaPending = true;
    } else {
      this.renewMedia();
    }
  }

  /** The losses of the side that has been down the longest. */
  private lossesInARow(): number {
    return Math.max(0, ...this.mediaLosses.values());
  }

  /** Once for a loss and once for media that does not come back; further attempts are silent. */
  private reportMedia(side: MeetingMediaSide, losses: number, diagnostics?: Promise<MeetingMediaDiagnostics>): void {
    if (losses > 2) return;
    const message = losses === 1
      ? 'The meeting media connection was lost.'
      : 'The meeting media connection could not be established. The network may block it.';
    const report = (details?: MeetingMediaDiagnostics): void => {
      if (this.inactive()) return;
      this.context.report(new MeetingError('unavailable', message, undefined, {
        media: mediaFailure(side, details),
      }));
    };
    if (diagnostics === undefined) {
      report();
      return;
    }
    void Promise.resolve(diagnostics).then(report, () => report());
  }

  /**
   * The first loss is replaced at once. While the media does not come up, the
   * waits grow: the session stays connected between the attempts, so chat and
   * events go on in a network that blocks media.
   */
  private renewMedia(): void {
    const losses = this.lossesInARow();
    if (losses < 2) {
      this.context.renew();
      return;
    }
    const delay = Math.min(MEDIA_RETRY_MAX_DELAY_MS, MEDIA_RETRY_BASE_DELAY_MS * 2 ** (losses - 2));
    this.mediaTimer ??= setTimeout(() => {
      this.mediaTimer = undefined;
      this.context.renew();
    }, delay);
  }

  /** A new attempt replaces both media connections. */
  private clearMedia(): void {
    clearTimeout(this.mediaTimer);
    this.mediaTimer = undefined;
    this.mediaPending = false;
  }

  destroy(): void {
    this.destroyed = true;
    this.pending = false;
    this.clearTimer();
    this.clearMedia();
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
    this.clearMedia();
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
    } else if (this.mediaPending) {
      this.mediaPending = false;
      this.renewMedia();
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
      this.clearMedia();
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
}

/** Builds the recovery controller used by a meeting session. */
export function createRecovery(context: MeetingRecoveryContext): MeetingRecovery {
  return new RecoveryController(context);
}
