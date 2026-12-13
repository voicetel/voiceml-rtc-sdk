import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory, SessionDescriptionHandlerOptions } from 'sip.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, parseSipMessage } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const activeDevices: Device[] = [];

async function flushMicrotasks(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const descriptionOptions: Array<SessionDescriptionHandlerOptions | undefined> = [];
  const baseFactory = registrar.sdhFactory();
  const recordingFactory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = baseFactory(session, options);
    const getDescription = sdh.getDescription.bind(sdh);
    sdh.getDescription = (getOptions, modifiers) => {
      descriptionOptions.push(getOptions);
      return getDescription(getOptions, modifiers);
    };
    return sdh;
  };
  const transport = new SipTransport({
    server: 'wss://edge.voiceml.voicetel.com:8089/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: recordingFactory,
  });
  const device = new Device(TOKEN, { transport });
  activeDevices.push(device);
  return { registrar, transport, device, descriptionOptions };
}

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
  vi.useRealTimers();
});

describe('ICE restart', () => {
  it('sends a re-INVITE with iceRestart after ICE fails and reports recovery', async () => {
    vi.useFakeTimers();
    const { registrar, device, descriptionOptions } = makeRig();
    const call = await device.connect({ params: { To: '+18029886911' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    const events: string[] = [];
    const errors: VoiceMLError[] = [];
    call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('error', (error) => errors.push(error));
    const invitesBefore = registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length;

    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('disconnected');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    await flushMicrotasks();

    const invitesAfter = registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length;
    expect(invitesAfter).toBeGreaterThan(invitesBefore);
    const restartOptions = descriptionOptions.filter(
      (options) => (options as { offerOptions?: RTCOfferOptions } | undefined)?.offerOptions?.iceRestart === true,
    );
    expect(restartOptions).toHaveLength(1);
    expect(call.status()).toBe('reconnecting');
    expect(events).toEqual([`reconnecting:${ErrorCode.MediaConnectionFailed}`]);

    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    await flushMicrotasks();

    expect(call.status()).toBe('open');
    expect(events).toEqual([
      `reconnecting:${ErrorCode.MediaConnectionFailed}`,
      'reconnected',
    ]);
    expect(errors).toEqual([]);
  });

  it('ends with media error 53405 when the restart is unanswered past its deadline', async () => {
    vi.useFakeTimers();
    const { registrar, device } = makeRig();
    registrar.script.challengeInvite = false;
    const handleClientMessage = registrar.handleClientMessage.bind(registrar);
    let inviteCount = 0;
    registrar.handleClientMessage = (raw) => {
      const message = parseSipMessage(raw);
      if (!message.isResponse && message.method === 'INVITE') {
        inviteCount += 1;
        if (inviteCount > 1) {
          registrar.received.push(message);
          return;
        }
      }
      handleClientMessage(raw);
    };

    const call = await device.connect({ params: { To: '+18029886911' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    const errors: VoiceMLError[] = [];
    let disconnected = false;
    call.on('error', (error) => errors.push(error));
    call.on('disconnect', () => {
      disconnected = true;
    });
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    await flushMicrotasks();
    expect(inviteCount).toBe(2);
    expect(call.status()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(disconnected).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(errors.map((error) => error.code)).toEqual([ErrorCode.MediaConnectionFailed]);
    expect(disconnected).toBe(true);
    expect(call.status()).toBe('closed');
  });

  it('restarts an established call after the signalling socket reconnects', async () => {
    const { registrar, transport, device, descriptionOptions } = makeRig();
    await device.register();
    const call = await device.connect({ params: { To: '+18029886911' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    registrar.dropConnection('network changed');
    await flushMicrotasks();
    expect(device.state).toBe('unregistered');
    transport.reconnectNow();
    await flushMicrotasks();

    expect(device.state).toBe('registered');
    expect(
      descriptionOptions.some(
        (options) => (options as { offerOptions?: RTCOfferOptions } | undefined)?.offerOptions?.iceRestart === true,
      ),
    ).toBe(true);
    expect(call.status()).toBe('reconnecting');

    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    await flushMicrotasks();
    expect(call.status()).toBe('open');
  });
});
