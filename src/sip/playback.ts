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

const needsGesture = (error: unknown): boolean => (error as Error | null)?.name === 'NotAllowedError';

/**
 * Plays the audio on the given speaker. What the browser refuses for want of
 * a user gesture is tried again once, inside the next one, while the user
 * activation is still valid:
 *
 * - Playing. It is reported, because nothing is heard until then.
 * - Choosing the speaker, which Safari refuses on a page nobody has clicked.
 *   The audio plays on the default one meanwhile, so it is reported only when
 *   the second try fails too.
 */
export function startPlayback(
  audio: HTMLAudioElement,
  deviceId: string,
  report: (error: PlaybackError) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  function onGesture(action: () => void): void {
    const run = (): void => {
      document.removeEventListener('click', run);
      document.removeEventListener('keydown', run);
      action();
    };
    document.addEventListener('click', run, { signal });
    document.addEventListener('keydown', run, { signal });
  }

  async function play(retry: boolean): Promise<void> {
    try {
      await audio.play?.();
    } catch (error) {
      if (signal.aborted) return;
      if (retry && needsGesture(error)) {
        onGesture(() => {
          if (audio.paused !== false) void play(false);
        });
      }
      report(new PlaybackError('Could not play remote audio.', error));
    }
  }

  async function choose(retry: boolean): Promise<void> {
    const before = audio.sinkId;
    try {
      await audio.setSinkId(deviceId);
    } catch (error) {
      if (signal.aborted) return;
      if (retry && needsGesture(error)) {
        onGesture(() => {
          // Another speaker may have been chosen since.
          if (audio.sinkId === before) void choose(false);
        });
        return;
      }
      report(new PlaybackError('Could not select the audio output.', error));
    }
  }

  async function start(): Promise<void> {
    if (deviceId && typeof audio.setSinkId === 'function') await choose(true);
    if (!signal.aborted) await play(true);
  }

  void start();
  return () => controller.abort();
}
