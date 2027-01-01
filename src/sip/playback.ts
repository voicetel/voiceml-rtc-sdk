import { ErrorCode, VoiceMLError } from '../errors.js';

export class PlaybackError extends VoiceMLError {
  constructor(message: string, cause: unknown) {
    super({
      code: ErrorCode.MediaConnectionFailed,
      name: 'PlaybackError',
      description: 'Remote audio playback needs attention.',
      explanation: message,
      causes: ['Browser playback policy or an unavailable output device.'],
      solutions: ['Check the output device and resume playback from a user gesture.'],
    }, message, cause);
  }
}

/** How many refused key presses are waited out before only a click is. */
const KEY_RETRIES = 5;
/** A click is always a user activation: what is refused after one is refused for good. */
const NO_RETRY = -1;

const needsGesture = (error: unknown): boolean => (error as Error | null)?.name === 'NotAllowedError';

/**
 * Plays the audio on the given speaker. What the browser refuses for want of
 * a user gesture is tried again inside the next one, while the user
 * activation is still valid. Not every key press is one (Escape is not), so a
 * refusal after a key press waits for the next gesture without a report:
 *
 * - Playing. It is reported, because nothing is heard until then.
 * - Choosing the speaker, which Safari refuses on a page nobody has clicked.
 *   The audio plays on the default one meanwhile, so it is reported only when
 *   it is refused after a click or fails for another reason.
 */
export function startPlayback(
  audio: HTMLAudioElement,
  deviceId: string,
  report: (error: PlaybackError) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  function onGesture(keys: number, action: (keys: number) => void): void {
    const run = (event: Event): void => {
      document.removeEventListener('click', run);
      document.removeEventListener('keydown', run);
      action(event.type === 'keydown' ? keys - 1 : NO_RETRY);
    };
    document.addEventListener('click', run, { signal });
    if (keys > 0) document.addEventListener('keydown', run, { signal });
  }

  async function play(keys: number, first = false): Promise<void> {
    try {
      await audio.play?.();
    } catch (error) {
      if (signal.aborted) return;
      if (keys !== NO_RETRY && needsGesture(error)) {
        onGesture(keys, (left) => {
          if (audio.paused !== false) void play(left);
        });
        if (!first) return;
      }
      report(new PlaybackError('Could not play remote audio.', error));
    }
  }

  async function choose(keys: number): Promise<void> {
    const before = audio.sinkId;
    try {
      await audio.setSinkId(deviceId);
    } catch (error) {
      if (signal.aborted) return;
      if (keys !== NO_RETRY && needsGesture(error)) {
        onGesture(keys, (left) => {
          // Another speaker may have been chosen since.
          if (audio.sinkId === before) void choose(left);
        });
        return;
      }
      report(new PlaybackError('Could not select the audio output.', error));
    }
  }

  async function start(): Promise<void> {
    if (deviceId && typeof audio.setSinkId === 'function') await choose(KEY_RETRIES);
    if (!signal.aborted) await play(KEY_RETRIES, true);
  }

  void start();
  return () => controller.abort();
}
