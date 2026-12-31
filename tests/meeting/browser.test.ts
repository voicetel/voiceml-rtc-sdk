// Real-browser meeting checks: the built browser bundle runs in Chromium and
// Firefox with fake cameras and microphones against the fake meeting server.
// Safari and mobile browsers are not covered here. The test is skipped when
// there is no built bundle or no Playwright browser executable.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import { BrowserFakeMeetingServer } from './browser/fake-server.js';
import type { MeetingSession } from '../../src/meeting/session.js';
import {
  openPairPage,
  type PairPageState,
  type PairTrackSummary,
} from './browser/pair-page.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const bundle = resolve(root, 'dist/browser/voiceml-rtc.min.js');
const built = existsSync(bundle);

function available(executable: string): boolean {
  try {
    return existsSync(executable);
  } catch {
    return false;
  }
}

async function waitFor<T>(check: () => Promise<T | false> | T | false, timeout = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== false) return value;
    if (Date.now() - started > timeout) throw new Error('timed out waiting for browser check');
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

interface MeetingPageState extends Record<string, unknown> {
  events: unknown[];
  open(): Promise<{ version: string; state: string; capabilities: unknown }>;
  state(): string;
  local(): unknown;
  participants(): { byId: Record<string, unknown> };
  setMic(enabled: boolean): Promise<unknown>;
  startVideo(): Promise<unknown>;
  stopVideo(): Promise<unknown>;
  /** The width of the own camera's picture as a video element shows it, 0 without one. */
  selfPicture(): Promise<number>;
  selectCamera(id: string): Promise<unknown>;
  setHand(raised: boolean): Promise<void>;
  sendChat(text: string): Promise<void>;
  sendReaction(emoji: string): Promise<void>;
  setLayer(id: string, layer: string): Promise<unknown>;
  setOutputDevice(id: string): Promise<unknown>;
  leave(): Promise<void>;
}

interface BrowserRun {
  browser: Browser;
  page: Page;
  server: FakeMeetingServer;
}

async function openPair(page: Page): Promise<{ microphone: unknown; camera: unknown; state: string }> {
  return page.evaluate(() => {
    const state = (window as unknown as { __pair: PairPageState }).__pair;
    return state.open();
  });
}

async function pairRemote(page: Page): Promise<PairTrackSummary[]> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.remote());
}

async function pairEvents(page: Page): Promise<Array<[string, PairTrackSummary]>> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.trackEvents());
}

async function pairCapture(page: Page): Promise<{ audio: number; video: number }> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.capture());
}

async function pairVideoPlaying(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.videoPlaying());
}

async function pairStopVideo(page: Page): Promise<unknown> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.stopVideo());
}

/** The width the own camera is captured at now. */
async function pairCameraWidth(page: Page): Promise<number | undefined> {
  return page.evaluate(() => {
    const { session } = (window as unknown as { __pair: { session: MeetingSession } }).__pair;
    return session.localTracks.find(({ source }) => source === 'camera')?.track.getSettings().width;
  });
}

async function pairLeave(page: Page): Promise<void> {
  return page.evaluate(() => (window as unknown as { __pair: PairPageState }).__pair.leave());
}

async function openPage(name: 'chromium' | 'firefox'): Promise<BrowserRun> {
  const server = await new FakeMeetingServer({ iceServers: [] }).start();
  const browser = name === 'chromium'
    ? await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--disable-features=LocalNetworkAccessChecks',
      ],
    })
    : await firefox.launch({
      headless: true,
      firefoxUserPrefs: {
        'media.navigator.streams.fake': true,
        'media.navigator.permission.disabled': true,
      },
    });
  const context = await browser.newContext(name === 'chromium' ? { permissions: ['camera', 'microphone'] } : {});
  const page = await context.newPage();
  await page.route(`${server.url}/`, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><body><script src="/bundle.js"></script></body></html>',
  }));
  await page.route(`${server.url}/bundle.js`, (route) => route.fulfill({
    contentType: 'application/javascript', body: readFileSync(bundle, 'utf8'),
  }));
  await page.goto(`${server.url}/`);
  await page.evaluate((token) => {
    const state: Record<string, unknown> = { events: [] };
    (window as unknown as { __meeting: Record<string, unknown> }).__meeting = state;
    const api = (window as unknown as { VoiceML: Record<string, unknown> }).VoiceML;
    state.api = api;
    state.open = async () => {
      const session = await (api.Meeting as {
        connect(options: Record<string, unknown>): Promise<Record<string, unknown>>;
      }).connect({ url: location.origin, token });
      state.session = session;
      const push = (name: string) => (...args: unknown[]) => {
        (state.events as unknown[]).push([name, ...args]);
      };
      for (const name of [
        'state', 'participants', 'track', 'speaker', 'chat', 'reaction',
        'hand', 'recording', 'mode', 'muted', 'removed', 'ended', 'error',
      ]) {
        (session.on as (event: string, listener: (...args: unknown[]) => void) => void)(name, push(name));
      }
      state.state = () => session.state;
      state.capabilities = () => (session.capabilities as () => unknown)();
      state.local = () => session.local;
      state.participants = () => session.participants;
      state.setMic = (enabled: boolean) => (session.setMicrophoneEnabled as (enabled: boolean) => Promise<unknown>)(enabled);
      state.startVideo = () => (session.startVideo as () => Promise<unknown>)();
      state.stopVideo = () => (session.stopVideo as () => Promise<unknown>)();
      state.selfPicture = async () => {
        const camera = (session.localTracks as Array<{ source: string; stream: MediaStream }>).find(({ source }) => source === 'camera');
        if (camera === undefined) return 0;
        const video = document.createElement('video');
        video.muted = true;
        video.srcObject = camera.stream;
        await video.play();
        const width = video.videoWidth;
        video.srcObject = null;
        return width;
      };
      state.selectCamera = (id: string) => (session.selectCamera as (id: string) => Promise<unknown>)(id);
      state.setHand = (raised: boolean) => (session.setHand as (raised: boolean) => Promise<void>)(raised);
      state.sendChat = (text: string) => (session.sendChat as (text: string) => Promise<void>)(text);
      state.sendReaction = (emoji: string) => (session.sendReaction as (emoji: string) => Promise<void>)(emoji);
      state.setLayer = (id: string, layer: string) => (session.setLayer as (id: string, layer: string) => Promise<unknown>)(id, layer);
      state.setOutputDevice = (id: string) => (session.setOutputDevice as (id: string) => Promise<unknown>)(id);
      state.leave = () => (session.leave as () => Promise<void>)();
      return {
        version: api.VERSION,
        state: session.state,
        capabilities: (session.capabilities as () => unknown)(),
      };
    };
  }, server.token);
  return { browser, page, server };
}

async function exerciseMeeting(run: BrowserRun): Promise<void> {
  const opened = await run.page.evaluate(async () => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.open();
  });
  expect(opened.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(opened.state).toBe('connected');
  expect(opened.capabilities).toMatchObject({
    audio: { supported: true },
    video: { supported: true },
  });
  await run.server.waitForHello();

  // Nobody is heard yet: the recording has its picture all the same.
  expect(await run.page.evaluate(async () => {
    const { session } = (window as unknown as { __meeting: { session: MeetingSession } }).__meeting;
    const recorder = session.createRecorder();
    let size = 0;
    recorder.on('data', (part) => { size += part.size; });
    await recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await recorder.stop();
    return size;
  })).toBeGreaterThan(0);

  // The first publish is refused as when the session was opened again: it is sent again on a new connection.
  run.server.failNext('publish', 409, 'conflict', 'the signaling session changed; retry');
  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setMic(true);
  })).toEqual({ status: 'ok' });
  await waitFor(() => run.server.requestsFor('publish').length === 2);
  expect(run.server.lastRequest('publish')?.body).toMatchObject({ tracks: [{ source: 'mic' }] });

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.startVideo();
  })).toEqual({ status: 'ok' });
  await waitFor(() => run.server.requestsFor('publish').length === 3);
  expect(run.server.lastRequest('publish')?.body).toMatchObject({
    tracks: expect.arrayContaining([
      expect.objectContaining({ source: 'mic' }),
      expect.objectContaining({ source: 'camera' }),
    ]),
  });

  const deviceId = await run.page.evaluate(async () => {
    const api = (window as unknown as { VoiceML: Record<string, unknown> }).VoiceML;
    const meeting = api.Meeting as {
      listDevices(kind: string): Promise<Array<{ kind: string; deviceId: string }>>;
    };
    const devices = await meeting.listDevices('videoinput');
    return devices.find((device) => device.kind === 'videoinput')?.deviceId ?? '';
  });
  expect(deviceId).not.toBe('');
  expect(await run.page.evaluate((id) => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.selectCamera(id);
  }, deviceId)).toEqual({ status: 'ok' });

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.stopVideo();
  })).toEqual({ status: 'ok' });
  await waitFor(() => run.server.requestsFor('unpublish').length === 1);

  // The camera starts again beside the media section the first one left.
  expect(await run.page.evaluate(async () => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    const started = await meeting.startVideo();
    const picture = await meeting.selfPicture();
    return [started, picture > 0, await meeting.stopVideo(), await meeting.selfPicture()];
  })).toEqual([{ status: 'ok' }, true, { status: 'ok' }, 0]);
  await waitFor(() => run.server.requestsFor('unpublish').length === 2);

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setMic(false);
  })).toEqual({ status: 'ok' });
  expect(run.server.lastRequest('state')?.body).toEqual({ micMuted: true });

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setLayer('missing', 'high');
  })).toMatchObject({ status: 'failed' });
  const outputDevice = await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setOutputDevice('speaker-1');
  });
  const outputSupported = await run.page.evaluate(() => typeof HTMLAudioElement.prototype.setSinkId === 'function');
  expect(outputDevice).toMatchObject(outputSupported ? { status: 'ok' } : { status: 'unsupported' });

  await run.page.evaluate(async () => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    await meeting.setHand(true);
    await meeting.sendChat('hello from the browser');
    await meeting.sendReaction('👍');
    meeting.events.length = 0;
  });
  expect(run.server.lastRequest('chat')?.body).toMatchObject({ text: 'hello from the browser' });
  expect(run.server.lastRequest('reaction')?.body).toEqual({ emoji: '👍' });
  expect(run.server.lastRequest('state')?.body).toEqual({ hand: true });

  const seq = run.server.sendEvent('participant.joined', {
    id: 'p2', displayName: 'Bob', role: 'member',
    state: { micMuted: false, cameraOff: false, hand: false, speaking: false },
  });
  run.server.sendEvent('chat', { id: 'c1', participantId: 'p2', text: 'hi back' }, seq + 1);
  run.server.sendEvent('hand', { participantId: 'p2', raised: true }, seq + 2);
  run.server.sendEvent('mode', { mode: 'audio_only' }, seq + 3);
  await waitFor(() => run.page.evaluate(() => {
    const events = (window as unknown as { __meeting: MeetingPageState }).__meeting.events as Array<[string, ...unknown[]]>;
    return events.filter(([name]) => name === 'chat' || name === 'hand' || name === 'mode').length === 3;
  }));
  expect(await run.page.evaluate(() => {
    const events = (window as unknown as { __meeting: MeetingPageState }).__meeting.events as Array<[string, ...unknown[]]>;
    return events.filter(([name]) => name === 'chat' || name === 'hand' || name === 'mode');
  })).toEqual([
    ['chat', { id: 'c1', participantId: 'p2', text: 'hi back' }],
    ['hand', { participantId: 'p2', raised: true }],
    ['mode', 'audio_only'],
  ]);

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.local();
  })).toMatchObject({ micMuted: true, cameraOff: true, hand: true });
  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return Object.keys(meeting.participants().byId).sort();
  })).toEqual(['p1', 'p2']);

  await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.leave();
  });
  await waitFor(() => run.server.requestsFor('leave').length === 1);
  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.state();
  })).toBe('closed');
}

async function exercisePair(browser: Browser, server: BrowserFakeMeetingServer): Promise<void> {
  console.info('Browser pair check uses fake signaling and fake capture; it does not prove a real media relay, TURN, or network loss.');
  const first = await openPairPage(browser, server, 'p1', bundle);
  const second = await openPairPage(browser, server, 'p2', bundle);
  try {
    const firstOpened = await openPair(first.page);
    expect(firstOpened.microphone).toMatchObject({ status: 'ok' });
    expect(firstOpened.camera).toMatchObject({ status: 'ok' });
    expect(firstOpened.state).toBe('connected');
    await waitFor(() => server.requestsFor('publish').length === 1);

    const secondOpened = await openPair(second.page);
    expect(secondOpened.microphone).toMatchObject({ status: 'ok' });
    expect(secondOpened.camera).toMatchObject({ status: 'ok' });
    expect(secondOpened.state).toBe('connected');
    await waitFor(() => server.requestsFor('publish').length === 2);
    await waitFor(async () => {
      const [firstRemote, secondRemote] = await Promise.all([pairRemote(first.page), pairRemote(second.page)]);
      return firstRemote.length === 2 && secondRemote.length === 2;
    });
    await waitFor(async () => (
      await pairVideoPlaying(first.page) && await pairVideoPlaying(second.page)
    ));

    // The preview was captured at 640x360; the adopted camera takes the policy's size.
    // Firefox's fake camera accepts new constraints without applying them.
    const width = browser.browserType().name() === 'chromium' ? 1280 : 640;
    await waitFor(async () => await pairCameraWidth(first.page) === width && await pairCameraWidth(second.page) === width);

    const firstRemote = await pairRemote(first.page);
    const secondRemote = await pairRemote(second.page);
    for (const remote of [firstRemote, secondRemote]) {
      expect(remote).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'mic', kind: 'audio' }),
        expect.objectContaining({ source: 'camera', kind: 'video' }),
      ]));
    }
    expect(firstRemote.every((track) => track.participantId === 'p2')).toBe(true);
    expect(secondRemote.every((track) => track.participantId === 'p1')).toBe(true);

    const firstEvents = await pairEvents(first.page);
    const secondEvents = await pairEvents(second.page);
    expect(firstEvents.filter(([name]) => name === 'trackSubscribed')).toHaveLength(2);
    expect(secondEvents.filter(([name]) => name === 'trackSubscribed')).toHaveLength(2);
    expect(firstEvents.filter(([name]) => name === 'error')).toEqual([]);
    expect(secondEvents.filter(([name]) => name === 'error')).toEqual([]);
    expect(await pairCapture(first.page)).toEqual({ audio: 1, video: 1 });
    expect(await pairCapture(second.page)).toEqual({ audio: 1, video: 1 });

    const publishes = server.requestsFor('publish');
    expect(publishes).toHaveLength(2);
    expect(publishes.map((request) => request.participantId).sort()).toEqual(['p1', 'p2']);
    for (const request of publishes) {
      const body = request.body as { tracks?: Array<{ source: string }> };
      expect(body.tracks?.map((track) => track.source)).toEqual(expect.arrayContaining(['mic', 'camera']));
    }

    const firstCamera = secondRemote.find((track) => track.participantId === 'p1' && track.source === 'camera');
    expect(firstCamera).toBeDefined();
    const firstCameraId = firstCamera!.trackId;
    expect(await pairStopVideo(first.page)).toEqual({ status: 'ok' });
    await waitFor(async () => {
      const [events, remote] = await Promise.all([pairEvents(second.page), pairRemote(second.page)]);
      return events.some(([name, track]) => name === 'trackUnsubscribed' && track.trackId === firstCameraId) &&
        remote.every((track) => track.trackId !== firstCameraId);
    });
    expect((await pairEvents(second.page)).filter(([name, track]) =>
      name === 'trackUnsubscribed' && track.trackId === firstCameraId)).toHaveLength(1);

    const secondCamera = (await pairRemote(first.page)).find((track) =>
      track.participantId === 'p2' && track.source === 'camera');
    expect(secondCamera).toBeDefined();
    const secondCameraId = secondCamera!.trackId;
    expect(await pairStopVideo(second.page)).toEqual({ status: 'ok' });
    await waitFor(async () => {
      const [events, remote] = await Promise.all([pairEvents(first.page), pairRemote(first.page)]);
      return events.some(([name, track]) => name === 'trackUnsubscribed' && track.trackId === secondCameraId) &&
        remote.every((track) => track.trackId !== secondCameraId);
    });
    expect((await pairEvents(first.page)).filter(([name, track]) =>
      name === 'trackUnsubscribed' && track.trackId === secondCameraId)).toHaveLength(1);
    expect(await pairCapture(first.page)).toEqual({ audio: 1, video: 1 });
    expect(await pairCapture(second.page)).toEqual({ audio: 1, video: 1 });
    expect(await pairVideoPlaying(first.page)).toBe(false);
    expect(await pairVideoPlaying(second.page)).toBe(false);

    await pairLeave(first.page);
    await pairLeave(second.page);
  } finally {
    await first.page.context().close();
    await second.page.context().close();
  }
}

const chromiumAvailable = built && available(chromium.executablePath());
const firefoxAvailable = built && available(firefox.executablePath());

describe.skipIf(!chromiumAvailable)('meeting browser check: Chromium', () => {
  let run: BrowserRun;
  let pairServer: BrowserFakeMeetingServer;

  beforeAll(async () => {
    run = await openPage('chromium');
    pairServer = await new BrowserFakeMeetingServer().start();
  }, 30_000);

  afterAll(async () => {
    await run?.browser.close();
    await run?.server.stop();
    await pairServer?.stop();
  });

  it('connects the bundle, captures fake camera and microphone, applies controls and leaves', async () => {
    await exerciseMeeting(run);
  }, 30_000);

  it('relays two preview publishers and renders each other remote video', async () => {
    await exercisePair(run.browser, pairServer);
  }, 60_000);
});

describe.skipIf(!firefoxAvailable)('meeting browser check: Firefox', () => {
  let run: BrowserRun;
  let pairServer: BrowserFakeMeetingServer;

  beforeAll(async () => {
    run = await openPage('firefox');
    pairServer = await new BrowserFakeMeetingServer().start();
  }, 30_000);

  afterAll(async () => {
    await run?.browser.close();
    await run?.server.stop();
    await pairServer?.stop();
  });

  it('connects the bundle, captures fake camera and microphone, applies controls and leaves', async () => {
    await exerciseMeeting(run);
  }, 30_000);

  it('relays two preview publishers and renders each other remote video', async () => {
    await exercisePair(run.browser, pairServer);
  }, 60_000);
});
