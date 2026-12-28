// Browser page harness for the two-participant meeting check. Capture and
// peer connections belong to the SDK bundle; this file only instruments and
// renders what the public session exposes.

import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import type { BrowserFakeMeetingServer } from './fake-server.js';

export interface PairTrackSummary {
  trackId: string;
  participantId: string;
  source: string;
  kind: string;
}

export interface PairPageState extends Record<string, unknown> {
  open(): Promise<{ microphone: unknown; camera: unknown; state: string }>;
  remote(): PairTrackSummary[];
  trackEvents(): Array<[string, PairTrackSummary]>;
  capture(): { audio: number; video: number };
  videoPlaying(): boolean;
  stopVideo(): Promise<unknown>;
  leave(): Promise<void>;
}

export interface PairRun {
  page: Page;
}

/** Opens one instrumented page against the browser-only fake service. */
export async function openPairPage(
  browser: Browser,
  server: BrowserFakeMeetingServer,
  participantId: 'p1' | 'p2',
  bundle: string,
): Promise<PairRun> {
  const context = await browser.newContext(
    browser.browserType().name() === 'chromium' && participantId === 'p1'
      ? { permissions: ['camera', 'microphone'] }
      : {},
  );
  const page = await context.newPage();
  await page.route(`${server.url}/`, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><body><script src="/bundle.js"></script></body></html>',
  }));
  await page.route(`${server.url}/bundle.js`, (route) => route.fulfill({
    contentType: 'application/javascript',
    body: readFileSync(bundle, 'utf8'),
  }));
  await page.goto(`${server.url}/`);
  await page.evaluate((token) => {
    const state: Record<string, unknown> = {
      events: [] as Array<[string, PairTrackSummary]>,
      captureCalls: { audio: 0, video: 0 },
      videos: [] as Array<{ trackId: string; element: HTMLVideoElement }>,
      playing: new Set<string>(),
    };
    const api = (window as unknown as { VoiceML: Record<string, unknown> }).VoiceML;
    const meeting = api.Meeting as {
      createPreview(): {
        startMicrophone(): Promise<unknown>;
        startCamera(): Promise<unknown>;
      };
      connect(options: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const media = navigator.mediaDevices;
    const originalGetUserMedia = media.getUserMedia.bind(media);
    media.getUserMedia = async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
      const calls = state.captureCalls as { audio: number; video: number };
      if (constraints.audio) calls.audio += 1;
      if (constraints.video) calls.video += 1;
      return originalGetUserMedia(constraints);
    };
    const summarize = (track: unknown): PairTrackSummary => {
      const item = track as {
        trackId?: unknown;
        participantId?: unknown;
        source?: unknown;
        kind?: unknown;
      };
      return {
        trackId: String(item.trackId ?? ''),
        participantId: String(item.participantId ?? ''),
        source: String(item.source ?? ''),
        kind: String(item.kind ?? ''),
      };
    };
    state.open = async () => {
      const preview = meeting.createPreview();
      // Start sequentially so this check does not depend on overlapping capture
      // cancellation behavior; each device is requested exactly once.
      const microphone = await preview.startMicrophone();
      const camera = await preview.startCamera();
      const session = await meeting.connect({
        url: location.origin,
        token,
        preview,
        playAudio: false,
      });
      state.session = session;
      state.preview = preview;
      const onTrack = (name: string) => (...args: unknown[]): void => {
        const summary = summarize(args[0]);
        (state.events as Array<[string, PairTrackSummary]>).push([name, summary]);
        if (name === 'trackSubscribed' && summary.kind === 'video') {
          const element = document.createElement('video');
          element.muted = true;
          element.autoplay = true;
          element.srcObject = (args[0] as { stream: MediaStream }).stream;
          document.body.appendChild(element);
          (state.videos as Array<{ trackId: string; element: HTMLVideoElement }>).push({
            trackId: summary.trackId,
            element,
          });
          element.addEventListener('playing', () => {
            (state.playing as Set<string>).add(summary.trackId);
          });
          void element.play().catch((error: unknown) => {
            state.videoError = String(error);
          });
        }
        if (name === 'trackUnsubscribed') {
          const videos = state.videos as Array<{ trackId: string; element: HTMLVideoElement }>;
          const index = videos.findIndex((item) => item.trackId === summary.trackId);
          if (index >= 0) {
            const [entry] = videos.splice(index, 1);
            entry.element.pause();
            entry.element.remove();
          }
          (state.playing as Set<string>).delete(summary.trackId);
        }
      };
      const on = (session.on as (event: string, listener: (...args: unknown[]) => void) => void).bind(session);
      on('trackSubscribed', onTrack('trackSubscribed'));
      on('trackUnsubscribed', onTrack('trackUnsubscribed'));
      on('error', (...args: unknown[]) => {
        (state.events as Array<[string, PairTrackSummary]>).push(['error', summarize(args[0])]);
      });
      return { microphone, camera, state: String(session.state) };
    };
    state.remote = (): PairTrackSummary[] => {
      const session = state.session as {
        remoteTracks: ReadonlyArray<{
          trackId: string;
          participantId: string;
          source: string;
          kind: string;
        }>;
      };
      return session.remoteTracks.map((track) => ({
        trackId: track.trackId,
        participantId: track.participantId,
        source: track.source,
        kind: track.kind,
      }));
    };
    state.trackEvents = (): Array<[string, PairTrackSummary]> => [
      ...(state.events as Array<[string, PairTrackSummary]>),
    ];
    state.capture = (): { audio: number; video: number } => ({
      ...(state.captureCalls as { audio: number; video: number }),
    });
    state.videoPlaying = (): boolean => (state.playing as Set<string>).size > 0;
    state.stopVideo = async (): Promise<unknown> => {
      const session = state.session as { stopVideo(): Promise<unknown> };
      return session.stopVideo();
    };
    state.leave = async (): Promise<void> => {
      const session = state.session as { leave(): Promise<void> };
      await session.leave();
    };
    (window as unknown as { __pair: PairPageState }).__pair = state as PairPageState;
  }, server.tokenFor(participantId));
  return { page };
}
