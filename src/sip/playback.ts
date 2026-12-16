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

/**
 * How long an element that is refused has to start by its `autoplay`. Safari
 * refuses `play()` on a page without a gesture, and lets the element start as
 * soon as the page has the microphone.
 */
const AUTOPLAY_GRACE_MS = 2_000;

/** Retry blocked audio once, inside the gesture so user activation is still valid. */
export function startPlayback(
  audio: HTMLAudioElement,
  deviceId: string,
  report: (error: PlaybackError) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  function reportUnlessStarted(error: PlaybackError): void {
    const timer = setTimeout(() => {
      if (audio.paused !== false) report(error);
    }, AUTOPLAY_GRACE_MS);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }

  async function play(retry: boolean): Promise<void> {
    try {
      await audio.play?.();
    } catch (error) {
      if (signal.aborted) return;
      const failure = new PlaybackError('Could not play remote audio.', error);
      if (retry && (error as Error | null)?.name === 'NotAllowedError') {
        const resume = (): void => {
          document.removeEventListener('click', resume);
          document.removeEventListener('keydown', resume);
          if (audio.paused !== false) void play(false);
        };
        document.addEventListener('click', resume, { signal });
        document.addEventListener('keydown', resume, { signal });
        if (audio.autoplay) {
          reportUnlessStarted(failure);
          return;
        }
      }
      report(failure);
    }
  }

  async function start(): Promise<void> {
    if (deviceId && typeof audio.setSinkId === 'function') {
      try {
        await audio.setSinkId(deviceId);
      } catch (error) {
        if (!signal.aborted) report(new PlaybackError('Could not select the audio output.', error));
      }
    }
    if (!signal.aborted) await play(true);
  }

  void start();
  return () => controller.abort();
}
