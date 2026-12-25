// Ownership of the microphone sip.js opens while it creates a call's first
// offer or answer. A selection made meanwhile supersedes that acquisition;
// closing the call releases a result that arrives too late.

import type { SessionDescriptionHandler } from 'sip.js' with { 'resolution-mode': 'import' };
import { MediaRuntime } from '../media/runtime.js';

interface MediaHandler extends SessionDescriptionHandler {
  setLocalMediaStream?(stream: MediaStream): Promise<void>;
}

interface InitialInputOptions {
  readonly ended: () => boolean;
  readonly constraints: () => MediaStreamConstraints | undefined;
  readonly pendingSelection: () => Promise<void>;
  readonly runtime?: MediaRuntime | undefined;
}

function stop(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

export class InitialInput {
  private generation = 0;
  private closed = false;
  // Kept by handler: a far-end transfer gives the call another one, which
  // needs an input of its own although the first one's was replaced.
  private readonly replaced = new WeakSet<SessionDescriptionHandler>();
  private readonly guarded = new WeakSet<SessionDescriptionHandler>();
  private held: (() => MediaStream | undefined) | undefined;
  private readonly tickets = new WeakMap<MediaStream, number>();
  private readonly runtime: MediaRuntime;

  constructor(private readonly options: InitialInputOptions) {
    this.runtime = options.runtime ?? new MediaRuntime();
  }

  private isClosed(): boolean {
    return this.closed || this.options.ended();
  }

  private obsolete(handler: SessionDescriptionHandler): boolean {
    return this.isClosed() || this.replaced.has(handler);
  }

  /** A selection started for this call: an initial result from before it is stale. */
  supersede(): void {
    if (!this.isClosed()) {
      this.generation += 1;
    }
  }

  /** The selected stream is in place on this handler, so it needs no initial stream. */
  markReplaced(handler: SessionDescriptionHandler): void {
    if (!this.isClosed()) {
      this.replaced.add(handler);
    }
  }

  close(): void {
    this.closed = true;
  }

  /**
   * Acquires the initial input. A pending selection supplies the constraints;
   * a failed one leaves the previous choice available to try here. A held
   * selection — a stream the application chose with `setInputDevice`, which
   * outlives its calls — answers instead of the browser: the call takes a
   * clone of it, so closing the call never closes the chosen microphone.
   */
  async acquire(
    fallback: MediaStreamConstraints,
    handler: SessionDescriptionHandler,
    held?: () => MediaStream | undefined,
  ): Promise<MediaStream> {
    this.held = held;
    this.guard(handler);
    for (;;) {
      await this.options.pendingSelection().catch(() => undefined);
      if (this.obsolete(handler)) {
        return this.runtime.createStream();
      }

      const generation = this.generation;
      const stream = await this.open(this.options.constraints() ?? fallback, generation, handler);
      if (!stream) {
        continue;
      }
      if (generation === this.generation && !this.obsolete(handler)) {
        this.tickets.set(stream, generation);
        return stream;
      }

      stop(stream);
      if (this.obsolete(handler)) {
        return this.runtime.createStream();
      }
    }
  }

  private async open(
    constraints: MediaStreamConstraints,
    generation: number,
    handler: SessionDescriptionHandler,
  ): Promise<MediaStream | undefined> {
    try {
      const held = this.held?.();
      return held ? held.clone() : await this.runtime.getUserMedia(constraints);
    } catch (error) {
      if (generation === this.generation && !this.obsolete(handler)) {
        throw error;
      }
      return this.obsolete(handler) ? this.runtime.createStream() : undefined;
    }
  }

  /**
   * Stop a result a selection superseded, and reopen the old choice only if
   * that selection failed. The reopen keeps the held selection: a failed
   * supersede leaves it in force, so what the call gets is a clone of it,
   * not a fresh acquisition under the last constraints.
   */
  private async refresh(stream: MediaStream, handler: MediaHandler): Promise<MediaStream | undefined> {
    const ticket = this.tickets.get(stream);
    if (ticket === undefined || ticket === this.generation) {
      return stream;
    }

    stop(stream);
    await this.options.pendingSelection().catch(() => undefined);
    if (this.obsolete(handler)) {
      return undefined;
    }
    return this.acquire(this.options.constraints() ?? { audio: true, video: false }, handler, this.held);
  }

  /**
   * Guards the hand-off into sip.js too, closing the gap between acquisition
   * and its `setLocalMediaStream` continuation.
   */
  guard(handler: SessionDescriptionHandler): void {
    const media = handler as MediaHandler;
    if (this.guarded.has(media) || typeof media.setLocalMediaStream !== 'function') {
      return;
    }

    const apply = media.setLocalMediaStream.bind(media);
    this.guarded.add(media);
    media.setLocalMediaStream = async (stream): Promise<void> => {
      let next = stream;
      for (;;) {
        if (this.isClosed()) {
          stop(next);
          return;
        }

        const current = await this.refresh(next, media);
        if (!current) {
          return;
        }
        next = current;
        try {
          await apply(next);
        } catch (error) {
          stop(next);
          if (!this.isClosed()) {
            throw error;
          }
        }
        if (this.isClosed()) {
          stop(next);
        }
        return;
      }
    };
  }
}
