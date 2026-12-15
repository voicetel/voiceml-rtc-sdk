// A signalling recovery is public only once the media is back too, including
// an ICE disconnection that deliberately never started an ICE restart.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const activeDevices: Device[] = [];

async function flush(turns = 80): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

async function makeRig(initialMedia: 'connected' | 'completed' = 'connected') {
  vi.useFakeTimers();
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.challengeInvite = false;
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 1_000,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    transport,
    logLevel: 'silent',
  });
  activeDevices.push(device);
  device.on('error', () => undefined);
  const call = await device.connect({ params: { To: 'client:bob' } });
  await flush();
  expect(call.status()).toBe('open');
  const ice = registrar.sdhs[0].fakePeerConnection;
  ice.setIceConnectionState(initialMedia);

  const events: string[] = [];
  call.on('reconnecting', ({ code }) => events.push(`reconnecting:${code}`));
  call.on('reconnected', () => events.push(`reconnected:${call.status()}`));
  call.on('warning', (name) => events.push(`warning:${name}`));
  call.on('warning-cleared', (name) => events.push(`warning-cleared:${name}`));
  call.on('disconnect', () => events.push('disconnect'));

  const drop = async (): Promise<void> => {
    registrar.dropConnection('network changed');
    await flush();
    expect(call.status()).toBe('reconnecting');
  };
  const restore = async (): Promise<void> => {
    transport.reconnectNow();
    await flush();
    expect(registrar.connectCount).toBe(2);
    // The initial INVITE and the successful offer that recovered the dialog.
    expect(registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE')).toHaveLength(2);
  };
  return { registrar, transport, device, call, ice, events, drop, restore };
}

function disconnectWarning(): string[] {
  return ['warning:ice-connectivity-lost'];
}

afterEach(() => {
  activeDevices.splice(0).forEach((device) => device.destroy());
  vi.useRealTimers();
});

describe('signalling recovery with plain disconnected ICE', () => {
  it('waits for media after the successful recovery re-INVITE, then reconnects exactly once', async () => {
    const { call, ice, events, drop, restore } = await makeRig();
    ice.setIceConnectionState('disconnected');
    expect(events).toEqual(disconnectWarning());
    // #120: without low-bytes evidence this alone is not a reconnection.
    expect(call.status()).toBe('open');

    await drop();
    expect(events).toEqual([...disconnectWarning(), 'reconnecting:53001']);
    await restore();

    // The dialog is back, but there is still no audio. This was the early
    // reconnected/open transition: reconnectingMedia was never set.
    expect(events).toEqual([...disconnectWarning(), 'reconnecting:53001']);
    expect(call.status()).toBe('reconnecting');

    ice.setIceConnectionState('connected');
    await flush();
    expect(events).toEqual([
      ...disconnectWarning(),
      'reconnecting:53001',
      'warning-cleared:ice-connectivity-lost',
      'reconnected:reconnecting',
    ]);
    expect(call.status()).toBe('open');

    ice.setIceConnectionState('connected');
    await flush();
    expect(events.filter((event) => event.startsWith('reconnected:'))).toHaveLength(1);
  });

  it('waits for signalling when media, and its gathering timer, recover first', async () => {
    const { call, ice, events, drop, restore } = await makeRig();
    ice.setIceConnectionState('disconnected');
    await drop();

    // #131: media recovery also cancels this deadline, but cannot complete
    // the public recovery while the signalling socket is still down.
    ice.setIceGatheringState('gathering');
    ice.setIceConnectionState('connected');
    await flush();
    expect(events).toEqual([
      ...disconnectWarning(),
      'reconnecting:53001',
      'warning-cleared:ice-connectivity-lost',
    ]);
    expect(call.status()).toBe('reconnecting');

    await restore();
    expect(events).toEqual([
      ...disconnectWarning(),
      'reconnecting:53001',
      'warning-cleared:ice-connectivity-lost',
      'reconnected:reconnecting',
    ]);
    expect(call.status()).toBe('open');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.filter((event) => event.startsWith('reconnected:'))).toHaveLength(1);
    expect(call.status()).toBe('open');
  });

  it('leaves a transient disconnection warning-only before a signalling recovery', async () => {
    const { call, ice, events, drop, restore } = await makeRig();
    ice.setIceConnectionState('disconnected');
    ice.setIceConnectionState('connected');
    expect(events).toEqual([
      ...disconnectWarning(),
      'warning-cleared:ice-connectivity-lost',
    ]);
    expect(call.status()).toBe('open');

    await drop();
    await restore();
    expect(events).toEqual([
      ...disconnectWarning(),
      'warning-cleared:ice-connectivity-lost',
      'reconnecting:53001',
      'reconnected:reconnecting',
    ]);
    expect(call.status()).toBe('open');
  });

  it.each(['connected', 'completed'] as const)('restores healthy %s media without an ICE restart', async (state) => {
    const { call, events, drop, restore } = await makeRig(state);
    await drop();
    await restore();

    expect(events).toEqual(['reconnecting:53001', 'reconnected:reconnecting']);
    expect(call.status()).toBe('open');
  });

  it.each(['media-first', 'signalling-first'] as const)('shares one recovery with failed media: %s', async (order) => {
    const { call, ice, events, drop, restore } = await makeRig();
    await drop();
    ice.setIceConnectionState('failed');
    await flush();
    expect(events).toEqual(['reconnecting:53001', 'reconnecting:53405']);

    if (order === 'signalling-first') {
      await restore();
      expect(call.status()).toBe('reconnecting');
      expect(events).not.toContain('reconnected:reconnecting');
      ice.setIceConnectionState('connected');
      await flush();
    } else {
      ice.setIceConnectionState('connected');
      await flush();
      expect(call.status()).toBe('reconnecting');
      expect(events).not.toContain('reconnected:reconnecting');
      await restore();
    }

    expect(events).toEqual([
      'reconnecting:53001',
      'reconnecting:53405',
      'warning-cleared:ice-connectivity-lost',
      'reconnected:reconnecting',
    ]);
    expect(call.status()).toBe('open');
  });

  it('keeps a local hangup terminal before signalling returns', async () => {
    const { call, ice, events, drop, transport } = await makeRig();
    ice.setIceConnectionState('disconnected');
    await drop();

    call.disconnect();
    expect(call.status()).toBe('closed');
    transport.reconnectNow();
    await flush();
    ice.setIceConnectionState('connected');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(events).toEqual([
      ...disconnectWarning(),
      'reconnecting:53001',
      'disconnect',
    ]);
    expect(call.status()).toBe('closed');
  });

  it('keeps a local hangup terminal after signalling returns but before media', async () => {
    const { call, ice, events, drop, restore } = await makeRig();
    ice.setIceConnectionState('disconnected');
    await drop();
    await restore();
    expect(events).not.toContain('reconnected:reconnecting');

    call.disconnect();
    ice.setIceConnectionState('connected');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(events).toEqual([
      ...disconnectWarning(),
      'reconnecting:53001',
      'disconnect',
    ]);
    expect(call.status()).toBe('closed');
  });
});
