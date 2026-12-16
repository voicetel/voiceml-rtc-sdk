import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory, SessionDescriptionHandlerOptions } from 'sip.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { VoiceMLError } from '../src/errors.js';
import { supportIceRestart } from '../src/sip/ice-restart.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, parseSipMessage } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const activeDevices: Device[] = [];

async function flushMicrotasks(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await settled();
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
    const call = await device.connect({ params: { To: '+18005550123' } });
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
    // The failure that ends the ICE cycle retries through 's backoff,
    // whose first delay is a millisecond.
    await vi.advanceTimersByTimeAsync(1);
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

  it('ends with code 31003 when the restart stays unanswered past the retry budget', async () => {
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

    const call = await device.connect({ params: { To: '+18005550123' } });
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
    // The attempt deadline retries with backoff, as 's does. sip.js
    // refuses a second invite while the unanswered one is still out, so
    // the retries wait within the call; the budget of 30 seconds, counted
    // from the first `reconnecting`, bounds them all the same.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(inviteCount).toBe(2);
    expect(disconnected).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(errors.map((error) => error.code)).toEqual([ErrorCode.ConnectionTimeout]);
    expect(disconnected).toBe(true);
    expect(call.status()).toBe('closed');
  });

  it('is not what brings an established call back on a new signalling socket', async () => {
    const { registrar, transport, device, descriptionOptions } = makeRig();
    await device.register();
    const call = await device.connect({ params: { To: '+18005550123' } });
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
    ).toBe(false);
    expect(call.status()).toBe('open');
  });

  // Answers the re-INVITEs of a call by script; the call itself is answered
  // as usual. The INVITEs sent so far are counted in `count`.
  function scriptReInvites(registrar: FakeRegistrar, statuses: Array<number | 'silent'>): { count: number } {
    registrar.script.challengeInvite = false;
    const deliver = registrar.handleClientMessage.bind(registrar);
    const sent = { count: 0 };
    registrar.handleClientMessage = (raw) => {
      if (!raw.startsWith('INVITE ')) {
        deliver(raw);
        return;
      }
      sent.count += 1;
      const status = sent.count === 1 ? undefined : statuses[sent.count - 2];
      if (status === 'silent') {
        return;
      }
      const usual = registrar.script.inviteBehavior;
      if (status !== undefined && status !== 200) {
        registrar.script.inviteBehavior = { mode: 'reject', status, reason: 'Refused' };
      }
      deliver(raw);
      registrar.script.inviteBehavior = usual;
    };
    return sent;
  }

  async function openCall(statuses: Array<number | 'silent'>) {
    vi.useFakeTimers();
    const rig = makeRig();
    const sent = scriptReInvites(rig.registrar, statuses);
    await rig.device.register();
    const call = await rig.device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    const ice = rig.registrar.sdhs[0].fakePeerConnection;
    const events: string[] = [];
    call.on('reconnecting', () => events.push('reconnecting'));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('error', (error) => events.push(`error:${error.code}`));
    call.on('disconnect', () => events.push('disconnect'));

    const dropSocket = async (): Promise<void> => {
      rig.registrar.dropConnection('network changed');
      rig.transport.reconnectNow();
      await flushMicrotasks(120);
    };
    const failMedia = async (): Promise<void> => {
      ice.setIceConnectionState('failed');
      await flushMicrotasks(120);
    };
    return { ...rig, call, sent, ice, events, dropSocket, failMedia };
  }

  it('restarts nothing when the media never stopped, as  restarts nothing healthy', async () => {
    const { call, events, ice, sent, dropSocket, descriptionOptions } = await openCall([200]);
    ice.setIceConnectionState('connected');
    await dropSocket();

    // The platform is asked for the dialog once, with an ordinary offer.
    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(sent.count).toBe(2);
    expect(
      descriptionOptions.some(
        (options) => (options as { offerOptions?: RTCOfferOptions } | undefined)?.offerOptions?.iceRestart === true,
      ),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.count).toBe(2);
    expect(call.status()).toBe('open');
  });

  it('is tried again after a wait when both ends began one (491)', async () => {
    const { call, events, sent, ice, failMedia } = await openCall([491, 200]);
    await failMedia();
    expect(sent.count).toBe(2);
    expect(call.status()).toBe('reconnecting');

    // This end placed the call, so it waits the longer time of RFC 3261 14.1.
    await vi.advanceTimersByTimeAsync(2_099);
    expect(sent.count).toBe(2);
    await vi.advanceTimersByTimeAsync(1_901);
    await flushMicrotasks(120);
    expect(sent.count).toBe(3);
    // The retry was answered; the media, when it returns, ends the recovery.
    ice.setIceConnectionState('connected');
    await flushMicrotasks();
    expect(events).toEqual(['reconnecting', 'reconnected']);
  });

  it('waits for the socket when that is lost during the wait, and keeps the call', async () => {
    const { registrar, transport, call, events, ice, failMedia } = await openCall([491, 200, 200, 200]);
    await failMedia();
    registrar.script.connectError = new Error('offline');
    registrar.dropConnection('network changed');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(events.filter((event) => event !== 'reconnecting')).toEqual([]);
    expect(call.status()).toBe('reconnecting');

    registrar.script.connectError = undefined;
    transport.reconnectNow();
    await vi.advanceTimersByTimeAsync(5_000);
    ice.setIceConnectionState('connected');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.status()).toBe('open');
    expect(events.at(-1)).toBe('reconnected');
    expect(events).not.toContain('disconnect');
  });

  it('is not tried again when the far side\'s own restart restored the media first', async () => {
    const { events, sent, ice, failMedia } = await openCall([491, 200]);
    await failMedia();
    ice.setIceConnectionState('checking');
    ice.setIceConnectionState('connected');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(sent.count).toBe(2);
    expect(events).toEqual(['reconnecting', 'reconnected']);
  });

  it.each([488, 500])('that is refused (%i) does not end a call whose media returns', async (status) => {
    const { call, events, ice, registrar } = await openCall([status]);
    const { sdhs } = registrar;
    const getDescription = sdhs[0].getDescription.bind(sdhs[0]);
    vi.spyOn(sdhs[0], 'getDescription').mockImplementationOnce((...args) => {
      // The browser finds a way again while the offer is on the way.
      ice.iceConnectionState = 'checking';
      return getDescription(...args);
    });
    ice.setIceConnectionState('failed');
    await flushMicrotasks(120);
    // The refused restart did the media no harm: when it connects, the
    // recovery is over, and the retry loop with it.
    ice.setIceConnectionState('connected');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it('that is refused ends a call whose media failed', async () => {
    const { events, ice } = await openCall([488]);
    ice.setIceConnectionState('failed');
    await flushMicrotasks(120);

    expect(events).toEqual(['reconnecting', 'disconnect', `error:${ErrorCode.MediaConnectionFailed}`]);
  });

  it.each([481, 408])('that finds the call gone from the platform (%i) ends it', async (status) => {
    const { events, failMedia } = await openCall([status]);
    await failMedia();

    expect(events).toEqual(['reconnecting', 'disconnect', `error:${ErrorCode.MediaConnectionFailed}`]);
  });

  it('that is not answered keeps the call while the retry budget lasts, and ends it after', async () => {
    const { call, events, failMedia } = await openCall(['silent']);
    await failMedia();
    await vi.advanceTimersByTimeAsync(15_000);

    // 's retry loop: the attempts go on, with backoff, until the
    // 30 seconds' budget from the first `reconnecting` runs out.
    expect(call.status()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(call.status()).toBe('closed');
    // The budget ran out on this side: a local media failure, marked as one,
    // so the call disconnects before the error is told, as 's does.
    expect(events).toEqual(['reconnecting', 'disconnect', `error:${ErrorCode.ConnectionTimeout}`]);
  });

  it('is asked for by that offer alone, and not by the next one', async () => {
    const { registrar, descriptionOptions, failMedia } = await openCall([200]);
    await failMedia();
    descriptionOptions.length = 0;
    registrar.sendRemoteReInvite();
    await flushMicrotasks();

    expect(descriptionOptions).toHaveLength(1);
    expect((descriptionOptions[0] as { offerOptions?: RTCOfferOptions }).offerOptions?.iceRestart).toBeUndefined();
  });

  it('has an offer that arrives while its own is being made answered 491', async () => {
    const { registrar, sent, ice, failMedia, call, events } = await openCall([200]);
    const sdh = registrar.sdhs[0];
    const getDescription = sdh.getDescription.bind(sdh);
    let gathered = (): void => undefined;
    vi.spyOn(sdh, 'getDescription').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (gathered = resolve));
      return getDescription(...args);
    });

    await failMedia();
    expect(sent.count).toBe(1);
    registrar.sendRemoteReInvite();
    await flushMicrotasks();
    expect(registrar.received.filter((message) => message.statusCode === 491)).toHaveLength(1);

    gathered();
    await flushMicrotasks(120);
    expect(sent.count).toBe(2);
    ice.setIceConnectionState('connected');
    await flushMicrotasks();
    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it('takes back an offer that was refused, so that the next one can be made', async () => {
    const { registrar, failMedia } = await openCall([491]);
    const connection = registrar.sdhs[0].peerConnection as unknown as Record<string, unknown>;
    const setLocalDescription = vi.fn(async () => undefined);
    Object.assign(connection, { signalingState: 'have-local-offer', setLocalDescription });
    await failMedia();

    expect(setLocalDescription).toHaveBeenCalledWith({ type: 'rollback' });
  });
});

describe('ICE gathering that fails, as  fails it', () => {
  async function openForGathering() {
    vi.useFakeTimers();
    const { registrar, device } = makeRig();
    registrar.script.challengeInvite = false;
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    const ice = registrar.sdhs[0].fakePeerConnection;
    const restarts = () =>
      registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length - 1;
    return { call, ice, restarts };
  }

  it('times out after fifteen seconds and restarts', async () => {
    const { call, ice, restarts } = await openForGathering();
    ice.setIceGatheringState('gathering');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(call.status()).toBe('open');
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(call.status()).toBe('reconnecting');
    expect(restarts()).toBe(1);
  });

  it('restarts when gathering completes without a candidate', async () => {
    const { call, ice, restarts } = await openForGathering();
    ice.setIceGatheringState('gathering');
    ice.setIceGatheringState('complete');
    await flushMicrotasks();
    expect(call.status()).toBe('reconnecting');
    expect(restarts()).toBe(1);
  });

  it('does nothing when gathering completes with a candidate', async () => {
    const { call, ice, restarts } = await openForGathering();
    ice.setIceGatheringState('gathering');
    ice.emitIceCandidate();
    ice.setIceGatheringState('complete');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.status()).toBe('open');
    expect(restarts()).toBe(0);
  });
});

describe('an ICE restart in the browser media handler', () => {
  const SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=setup:actpass\r\na=mid:0\r\n';
  const restart = { offerOptions: { iceRestart: true } } as SessionDescriptionHandlerOptions;

  function makeHandler() {
    const steps: string[] = [];
    const connection = {
      signalingState: 'stable',
      localDescription: null as RTCSessionDescriptionInit | null,
      createOffer: async () => ({ type: 'offer', sdp: SDP }),
      setLocalDescription: async ({ type, sdp }: RTCSessionDescriptionInit) => {
        steps.push(`local ${type}${sdp?.includes('tls-id') ? ' with tls-id' : ''}`);
      },
      setRemoteDescription: async ({ type, sdp }: RTCSessionDescriptionInit) => {
        steps.push(`remote ${type} ${sdp}`);
      },
    };
    const browserHandler = {
      peerConnection: connection,
      close: () => undefined,
      hasDescription: () => true,
      sendDtmf: () => true,
      getDescription: async () => {
        steps.push('usual get');
        connection.localDescription = { type: 'offer', sdp: SDP };
        return { body: SDP, contentType: 'application/sdp' };
      },
      setDescription: async () => {
        steps.push('usual set');
      },
    };
    return { handler: supportIceRestart(browserHandler), steps };
  }

  const tlsId = (body: string) => /a=setup:actpass\r\na=tls-id:([0-9a-f]{32})\r\na=mid:0/.exec(body)?.[1];

  it('names the same DTLS association in each description of a call, and another for another call', async () => {
    const { handler } = makeHandler();
    const first = tlsId((await handler.getDescription()).body);
    const second = tlsId((await handler.getDescription(restart)).body);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(tlsId((await makeHandler().handler.getDescription()).body)).not.toBe(first);
  });

  it('applies the offer with its answer, and not before', async () => {
    const { handler, steps } = makeHandler();
    await handler.getDescription();
    await handler.setDescription('first');
    steps.length = 0;

    await handler.getDescription(restart);
    expect(steps).toEqual([]);
    const seen: string[] = [];
    await handler.setDescription('answer', undefined, [
      async (description) => {
        seen.push(description.type);
        return { ...description, sdp: 'modified' };
      },
    ]);
    expect(seen).toEqual(['answer']);
    expect(steps).toEqual(['local offer', 'remote answer modified']);

    steps.length = 0;
    await handler.setDescription('an offer from the far side');
    expect(steps).toEqual(['usual set']);
  });

  it('leaves the offer to sip.js in Firefox, still with the DTLS association', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0' });
    try {
      const { handler, steps } = makeHandler();
      const first = tlsId((await handler.getDescription()).body);
      steps.length = 0;
      expect(tlsId((await handler.getDescription(restart)).body)).toBe(first);
      await handler.setDescription('answer');
      expect(steps).toEqual(['usual get', 'usual set']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forgets an offer that was refused', async () => {
    const { handler, steps } = makeHandler();
    await handler.getDescription();
    await handler.getDescription(restart);
    await handler.rollbackDescription?.();
    await handler.rollbackDescription?.();
    steps.length = 0;
    await handler.setDescription('an offer from the far side');
    expect(steps).toEqual(['usual set']);
  });

  it('leaves the first offer of a call to sip.js', async () => {
    const { handler, steps } = makeHandler();
    await handler.getDescription(restart);
    expect(steps).toEqual(['usual get']);
  });

  it('passes on a failure to apply the answer', async () => {
    const { handler } = makeHandler();
    await handler.getDescription();
    await handler.getDescription(restart);
    const fault = new Error('no');
    await expect(handler.setDescription('answer', undefined, [() => Promise.reject(fault)])).rejects.toBe(fault);
  });
});
