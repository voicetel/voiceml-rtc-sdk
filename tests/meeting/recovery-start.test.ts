// A reconnect restores what is published. What the person asks for while it
// runs, and what already ran before it, must both come out of it unharmed.
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { Meeting, type MeetingSession } from '../../src/meeting/session.js';
import { MeetingState } from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection } from '../helpers/fake-meeting-media.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  FakeRTCPeerConnection.reset();
});

async function waitFor(condition: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(condition()).toBe(true), { timeout: 3000, interval: 3 });
}

async function open(): Promise<{
  server: FakeMeetingServer; session: MeetingSession; media: FakeMediaDevices; mic: FakeMediaTrack; published(): string[];
}> {
  const server = new FakeMeetingServer();
  await server.start();
  cleanups.push(() => server.stop());
  const media = new FakeMediaDevices();
  const mic = new FakeMediaTrack('audio', 'mic');
  media.queueAudio(new FakeMediaStream([mic]));
  vi.stubGlobal('navigator', { mediaDevices: media });
  vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
  const session = await Meeting.connect({
    url: server.url, token: server.token, audio: true, webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  cleanups.push(() => session.destroy());
  session.on('error', () => undefined);
  await server.waitForHello();
  await waitFor(() => server.requestsFor('publish').length === 1);
  const published = (): string[] =>
    (server.lastRequest('publish')?.body as { tracks: Array<{ source: string }> }).tracks.map((track) => track.source);
  return { server, session, media, mic, published };
}

/** Drops the connection and runs the action as soon as the session is connected again, before anything is restored. */
async function reconnectAnd<T>(server: FakeMeetingServer, session: MeetingSession, act: () => Promise<T>): Promise<T> {
  const acted = new Promise<T>((resolve, reject) => {
    const onState = (state: string): void => {
      if (state !== MeetingState.Connected) return;
      session.off('state', onState);
      act().then(resolve, reject);
    };
    session.on('state', onState);
  });
  server.closeSockets(4000, 'network lost');
  return acted;
}

/** A capture that answers after the reconnect has restored what was published. */
async function late(server: FakeMeetingServer, track: FakeMediaTrack): Promise<FakeMediaStream> {
  const before = server.requestsFor('publish').length;
  await waitFor(() => server.requestsFor('publish').length > before);
  await settled();
  return new FakeMediaStream([track]);
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

describe('actions around a reconnect', () => {
  it('starts the camera that is asked for while the reconnect restores the microphone', async () => {
    const { server, session, media, published } = await open();
    const camera = new FakeMediaTrack('video', 'camera');
    media.queueVideo(new FakeMediaStream([new FakeMediaTrack('video', 'earlier')]));
    expect(await session.startVideo()).toEqual({ status: 'ok' });
    expect(await session.stopVideo()).toEqual({ status: 'ok' });
    media.queueVideo(late(server, camera));
    expect(await reconnectAnd(server, session, () => session.startVideo())).toEqual({ status: 'ok' });
    await settled();
    expect(published()).toEqual(['mic', 'camera']);
    expect(camera.stopCount).toBe(0);
    expect(session.local.cameraOff).toBe(false);
  });

  it('starts the screen share that is asked for while the reconnect restores the microphone', async () => {
    const { server, session, media, published } = await open();
    const screen = new FakeMediaTrack('video', 'screen');
    media.queueScreen(late(server, screen));
    expect(await reconnectAnd(server, session, () => session.startScreenShare())).toEqual({ status: 'ok' });
    await settled();
    expect(published()).toEqual(['mic', 'screen']);
    expect(screen.stopCount).toBe(0);
    expect(session.local.sharingScreen).toBe(true);
  });

  it('keeps an unmute that is asked for while the reconnect restores the microphone', async () => {
    const { server, session, mic } = await open();
    expect(await session.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    expect(mic.enabled).toBe(false);
    expect(await reconnectAnd(server, session, () => session.setMicrophoneEnabled(true))).toEqual({ status: 'ok' });
    await settled();
    expect(mic.enabled).toBe(true);
    expect(session.local.micMuted).toBe(false);
  });

  it('keeps what was running before: a share goes on, a muted microphone stays muted, a stopped camera stays off', async () => {
    const { server, session, media, mic, published } = await open();
    const camera = new FakeMediaTrack('video', 'camera');
    const screen = new FakeMediaTrack('video', 'screen');
    media.queueVideo(new FakeMediaStream([camera]));
    media.queueScreen(new FakeMediaStream([screen]));
    expect(await session.startVideo()).toEqual({ status: 'ok' });
    expect(await session.stopVideo()).toEqual({ status: 'ok' });
    expect(await session.startScreenShare()).toEqual({ status: 'ok' });
    expect(await session.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    const before = server.requestsFor('publish').length;
    server.closeSockets(4000, 'network lost');
    await waitFor(() => server.requestsFor('publish').length > before);
    await settled();
    expect(published()).toEqual(['mic', 'screen']);
    expect(screen.stopCount).toBe(0);
    expect(session.local).toMatchObject({ micMuted: true, cameraOff: true, sharingScreen: true });
    expect(mic.enabled).toBe(false);
    expect(camera.stopCount).toBe(1);
  });

  it('turns the microphone, camera and share off at once while reconnecting, and publishes none of it again', async () => {
    const { server, session, media, mic } = await open();
    const camera = new FakeMediaTrack('video', 'camera');
    const screen = new FakeMediaTrack('video', 'screen');
    media.queueVideo(new FakeMediaStream([camera]));
    media.queueScreen(new FakeMediaStream([screen]));
    await session.startVideo();
    await session.startScreenShare();
    const before = server.requestsFor('publish').length;
    server.closeSockets(4000, 'network lost');
    await waitFor(() => session.state === MeetingState.Reconnecting);

    const off = [session.setMicrophoneEnabled(false), session.stopVideo(), session.stopScreenShare()];
    expect([mic.enabled, camera.stopCount, screen.stopCount]).toEqual([false, 1, 1]);
    expect(session.localTracks.map((track) => track.source)).toEqual(['mic']);
    expect(await Promise.all(off)).toEqual([{ status: 'ok' }, { status: 'ok' }, { status: 'ok' }]);
    await expect(session.startVideo()).rejects.toThrow('needs a connected session');
    await expect(session.startScreenShare()).rejects.toThrow('needs a connected session');
    await expect(session.setMicrophoneEnabled(true)).rejects.toThrow('needs a connected session');

    await waitFor(() => server.requestsFor('publish').length > before);
    await settled();
    expect(server.requestsFor('publish').slice(before).map((request) =>
      (request.body as { tracks: Array<{ source: string }> }).tracks.map((track) => track.source))).toEqual([['mic']]);
    expect(session.local).toMatchObject({ micMuted: true, cameraOff: true, sharingScreen: false });
    expect(mic.enabled).toBe(false);
    expect(server.lastRequest('state')?.body).toMatchObject({ micMuted: true, cameraOff: true });
    expect([camera.stopCount, screen.stopCount]).toEqual([1, 1]);
  });

  it('leaves out of the restore what is turned off just before it, and tells the service', async () => {
    const { server, session, media, published } = await open();
    const camera = new FakeMediaTrack('video', 'camera');
    media.queueVideo(new FakeMediaStream([camera]));
    await session.startVideo();
    const result = reconnectAnd(server, session, () => {
      const stopping = session.stopVideo();
      expect(camera.stopCount).toBe(1);
      return stopping;
    });
    expect(await result).toEqual({ status: 'ok' });
    await settled();
    expect(published()).toEqual(['mic']);
    expect(session.local.cameraOff).toBe(true);
    expect(server.requestsFor('state').some((request) => (request.body as { cameraOff?: boolean }).cameraOff === true)).toBe(true);
  });

  it('does not let an unmute that still waits undo a later mute', async () => {
    const { session, mic } = await open();
    await session.setMicrophoneEnabled(false);
    const enabled: boolean[] = [];
    let value = mic.enabled;
    Object.defineProperty(mic, 'enabled', { get: () => value, set: (next: boolean) => { value = next; enabled.push(next); } });
    const unmuting = session.setMicrophoneEnabled(true);
    const muting = session.setMicrophoneEnabled(false);
    expect(await Promise.all([unmuting, muting])).toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(enabled).not.toContain(true);
    expect(session.local.micMuted).toBe(true);
    expect(await session.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(value).toBe(true);
  });
});
