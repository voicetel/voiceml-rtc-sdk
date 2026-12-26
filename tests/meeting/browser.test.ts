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

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setMic(true);
  })).toEqual({ status: 'ok' });
  await waitFor(() => run.server.requestsFor('publish').length === 1);
  expect(run.server.lastRequest('publish')?.body).toMatchObject({ tracks: [{ source: 'mic' }] });

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.startVideo();
  })).toEqual({ status: 'ok' });
  await waitFor(() => run.server.requestsFor('publish').length === 2);
  expect(run.server.lastRequest('publish')?.body).toMatchObject({
    tracks: expect.arrayContaining([
      expect.objectContaining({ source: 'mic' }),
      expect.objectContaining({ source: 'camera' }),
    ]),
  });

  const deviceId = await run.page.evaluate(async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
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

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setMic(false);
  })).toEqual({ status: 'ok' });
  expect(run.server.lastRequest('state')?.body).toEqual({ micMuted: true });

  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setLayer('missing', 'high');
  })).toMatchObject({ status: 'failed' });
  expect(await run.page.evaluate(() => {
    const meeting = (window as unknown as { __meeting: MeetingPageState }).__meeting;
    return meeting.setOutputDevice('speaker-1');
  })).toMatchObject({ status: 'unsupported' });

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

const chromiumAvailable = built && available(chromium.executablePath());
const firefoxAvailable = built && available(firefox.executablePath());

describe.skipIf(!chromiumAvailable)('meeting browser check: Chromium', () => {
  let run: BrowserRun;

  beforeAll(async () => {
    run = await openPage('chromium');
  }, 30_000);

  afterAll(async () => {
    await run?.browser.close();
    await run?.server.stop();
  });

  it('connects the bundle, captures fake camera and microphone, applies controls and leaves', async () => {
    await exerciseMeeting(run);
  }, 30_000);
});

describe.skipIf(!firefoxAvailable)('meeting browser check: Firefox', () => {
  let run: BrowserRun;

  beforeAll(async () => {
    run = await openPage('firefox');
  }, 30_000);

  afterAll(async () => {
    await run?.browser.close();
    await run?.server.stop();
  });

  it('connects the bundle, captures fake camera and microphone, applies controls and leaves', async () => {
    await exerciseMeeting(run);
  }, 30_000);
});
