// Multi-call device controls and media handoff, over the real SIP transport
// against the in-memory registrar and through the transport seam. Everything
// here is simulated: no sockets, no browser audio and no live calls.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Call, callTransport } from '../src/call.js';
import { Device } from '../src/device.js';
import type { DeviceOptions } from '../src/device.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, voiceMLError } from '../src/errors.js';
import type { CallControlResult } from '../src/index.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import type { TransportCapabilities } from '../src/transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { FakeTransport, flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.example.com/ws';

const activeDevices: Device[] = [];

interface FakeAudio {
  srcObject: unknown;
  autoplay: boolean;
  paused: boolean;
  sinkId: string;
  plays: number;
  pauses: number;
  play(): Promise<void>;
  pause(): void;
  setSinkId(id: string): Promise<void>;
}

let createdAudios: FakeAudio[] = [];

function installAudio(): void {
  createdAudios = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const audio: FakeAudio = {
        srcObject: null,
        autoplay: false,
        paused: true,
        sinkId: '',
        plays: 0,
        pauses: 0,
        play: async () => {
          audio.plays += 1;
          audio.paused = false;
        },
        pause: () => {
          audio.pauses += 1;
          audio.paused = true;
        },
        setSinkId: async (id: string) => {
          audio.sinkId = id;
        },
      };
      createdAudios.push(audio);
      return audio;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeRig(
  overrides: Partial<SipTransportOptions> = {},
  deviceOptions: Partial<DeviceOptions> = {},
  token = TOKEN,
  options?: { registrar?: FakeRegistrar; server?: string },
) {
  const registrar = options?.registrar ?? new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: options?.server ?? SERVER,
    domain: DOMAIN,
    dtmfPauseMs: 25,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(token, { transport, ...deviceOptions });
  activeDevices.push(device);
  return { registrar, transport, device };
}

const invAfter = (registrar: FakeRegistrar, from: number) =>
  registrar.received.slice(from).filter((m) => !m.isResponse && m.method === 'INVITE');

const directions = (body: string) => [...body.matchAll(/^a=(sendonly|recvonly|sendrecv|inactive)$/gm)].map(([, d]) => d);

async function openCall(device: Device, to = '+18005550123'): Promise<Call> {
  const call = await device.connect({ params: { To: to } });
  await open(call);
  return call;
}

async function open(call: Call): Promise<void> {
  for (let i = 0; i < 8 && call.status() !== 'open' && call.status() !== 'closed'; i += 1) {
    await flushMicrotasks();
  }
  expect(call.status()).toBe('open');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await flushMicrotasks();
  }
}

function valueOf<T>(result: CallControlResult<T>): T {
  if (result.status !== 'ok') throw new Error(`Expected ok, got unsupported: ${result.reason}`);
  if (result.value === undefined) throw new Error('Expected a value');
  return result.value;
}

async function pendingIncoming(device: Device, registrar: FakeRegistrar): Promise<Call> {
  let incoming: Call | undefined;
  device.once('incoming', (call) => {
    incoming = call;
  });
  registrar.sendIncomingInvite({ from: 'client:carol' });
  await settle();
  expect(incoming).toBeDefined();
  return incoming!;
}

const trackOf = (call: Call): MediaStreamTrack => {
  const track = call.getLocalStream()?.getAudioTracks()[0];
  if (!track) throw new Error('The call has no local audio track');
  return track;
};

interface DialogSnapshot {
  callId: string;
  fromHeader: string;
  toHeader: string;
  remoteCSeq: number;
}

function outgoingDialog(registrar: FakeRegistrar): DialogSnapshot {
  const dialog = (registrar as unknown as { lastOutgoingDialog?: DialogSnapshot }).lastOutgoingDialog;
  if (!dialog) throw new Error('No outgoing dialog');
  return dialog;
}

/** Sends a remote BYE on a saved outgoing dialog, over the connection it came by. */
function remoteBye(registrar: FakeRegistrar, dialog: DialogSnapshot): void {
  const invite = registrar.received.find((m) => !m.isResponse && m.method === 'INVITE' && headerOf(m, 'call-id') === dialog.callId);
  const contact = invite ? headerOf(invite, 'contact') ?? '' : '';
  const target = /<([^>]+)>/.exec(contact)?.[1] ?? (registrar as unknown as { lastContact: string }).lastContact;
  dialog.remoteCSeq += 1;
  const raw = [
    `BYE ${target} SIP/2.0`,
    `Via: SIP/2.0/WSS ${registrar.domain};branch=z9hG4bKbye${dialog.remoteCSeq}`,
    'Max-Forwards: 70',
    `To: ${dialog.fromHeader}`,
    `From: ${dialog.toHeader}`,
    `Call-ID: ${dialog.callId}`,
    `CSeq: ${dialog.remoteCSeq} BYE`,
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n');
  const origin = registrar.origins.get(dialog.callId) ?? registrar.activeTransport;
  origin?.onMessage?.(raw);
}

describe('capabilities', () => {
  it('reports the supported controls on the SIP transport and unsupported ones with reasons', () => {
    const { device } = makeRig();
    const capabilities = device.capabilities;

    for (const name of ['hold', 'multiCall', 'callWaiting', 'swap', 'consult', 'cancelConsult', 'deviceHandoff', 'mediaHandoff'] as const) {
      expect(capabilities[name].supported, name).toBe(true);
      expect(capabilities[name].reason, name).toBeUndefined();
    }
    expect(capabilities.completeTransfer.supported).toBe(false);
    expect(capabilities.completeTransfer.reason).toMatch(/transfer/i);
    expect(capabilities.threeWay.supported).toBe(false);
    expect(capabilities.threeWay.reason).toMatch(/three-way|bridge/i);
    expect(Object.isFrozen(capabilities)).toBe(true);
  });

  it('reports the additive controls unsupported on a transport that declares none, changing nothing', async () => {
    const token = tokenExpiringAt(FUTURE_EXP, 'alice');
    const transport = new FakeTransport();
    const device = new Device(token, { transport, logLevel: 'silent' });
    activeDevices.push(device);
    expect(device.capabilities.hold.supported).toBe(true);
    for (const name of ['multiCall', 'callWaiting', 'swap', 'consult', 'cancelConsult', 'deviceHandoff', 'mediaHandoff'] as const) {
      expect(device.capabilities[name].supported, name).toBe(false);
      expect(device.capabilities[name].reason, name).toEqual(expect.any(String));
    }
    expect(device.capabilities.completeTransfer.supported).toBe(false);
    expect(device.capabilities.threeWay.supported).toBe(false);

    transport.deliver({ CallSid: 'CA' + '1'.repeat(32) });
    await flushMicrotasks();
    const waiting = device.waitingCalls[0]!;
    expect(device.waitingCalls).toEqual([waiting]);
    const waitingAnswer = await device.answerWaiting(waiting);
    expect(waitingAnswer).toMatchObject({ status: 'unsupported' });
    expect(waiting.status()).toBe('pending');
    expect(transport.calls[0]!.accepted).toBe(0);
    waiting.ignore();

    const call = await device.connect({ params: { To: 'client:bob' } });
    transport.calls[1]!.answer();
    expect(device.activeCalls).toEqual([call]);
    expect(device.heldCalls).toEqual([]);

    for (const result of [
      await device.connectAdditional({ params: { To: 'client:carol' } }),
      await device.swapCall(call),
      await device.handoffMedia(call, call),
      await device.consult(call, { params: { To: 'client:carol' } }),
      await device.cancelConsult(call),
      await device.completeConsultTransfer(call),
      await device.startThreeWay(call),
      await device.handoffCall(call, new Device(token, { transport: new FakeTransport(), logLevel: 'silent' })),
    ]) {
      expect(result.status).toBe('unsupported');
    }
    expect(transport.calls).toHaveLength(2);
    expect(call.status()).toBe('open');
    expect(call.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([call]);

    await call.hold();
    expect(device.heldCalls).toEqual([call]);
    expect(device.activeCalls).toEqual([]);
    await call.hold(false);
    expect(device.heldCalls).toEqual([]);
  });

  it('detects a transport that declares some capabilities only', async () => {
    const token = tokenExpiringAt(FUTURE_EXP, 'alice');
    const transport = new FakeTransport();
    Object.assign(transport, { capabilities: { hold: true, multiCall: true, mediaHandoff: false } satisfies TransportCapabilities });
    const device = new Device(token, { transport, logLevel: 'silent' });
    activeDevices.push(device);
    expect(device.capabilities.multiCall.supported).toBe(true);
    expect(device.capabilities.mediaHandoff.supported).toBe(false);
    expect(device.capabilities.deviceHandoff.supported).toBe(false);

    const call = await device.connect({ params: { To: 'client:bob' } });
    transport.calls[0]!.answer();
    const second = await device.connectAdditional({ params: { To: 'client:carol' } });
    expect(second.status).toBe('ok');
    expect(valueOf(second)).toBeInstanceOf(Call);
    expect(call.isOnHold()).toBe(true);
  });
});

describe('audio isolation', () => {
  it('holds a call without sending or playing, and resumes both', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    await settle();
    expect(createdAudios).toHaveLength(1);
    const audio = createdAudios[0]!;
    expect(audio.paused).toBe(false);
    expect(trackOf(call).enabled).toBe(true);

    const baseline = registrar.received.length;
    await call.hold();
    expect(call.isOnHold()).toBe(true);
    expect(trackOf(call).enabled).toBe(false);
    expect(audio.paused).toBe(true);
    expect(directions(invAfter(registrar, baseline)[1]!.body)).toEqual(['sendonly']);

    await call.hold(false);
    await settle();
    expect(call.isOnHold()).toBe(false);
    expect(trackOf(call).enabled).toBe(true);
    expect(audio.paused).toBe(false);
    expect(directions(invAfter(registrar, baseline)[3]!.body)).toEqual(['sendrecv']);
  });

  it('keeps a muted call muted across hold and resume', async () => {
    installAudio();
    const { device } = makeRig();
    const call = await openCall(device);
    await settle();
    call.mute(true);
    expect(trackOf(call).enabled).toBe(false);

    await call.hold();
    await call.hold(false);
    await settle();
    expect(call.isMuted()).toBe(true);
    expect(trackOf(call).enabled).toBe(false);
    expect(createdAudios[0]!.paused).toBe(false);

    call.mute(false);
    expect(trackOf(call).enabled).toBe(true);
  });

  it('pauses and resumes every extra speaker with the hold', async () => {
    installAudio();
    const { device, transport } = makeRig();
    const call = await openCall(device);
    await transport.useOutputs(['desk', 'lobby']);
    await settle();
    expect(createdAudios).toHaveLength(2);
    const [desk, lobby] = createdAudios as [FakeAudio, FakeAudio];
    expect(desk.paused).toBe(false);
    expect(lobby.paused).toBe(false);

    await call.hold();
    expect(desk.paused).toBe(true);
    expect(lobby.paused).toBe(true);
    await call.hold(false);
    await settle();
    expect(desk.paused).toBe(false);
    expect(lobby.paused).toBe(false);
  });

  it('isolates a call without signalling for a handoff, and restores it', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    await settle();
    const audio = createdAudios[0]!;
    const baseline = registrar.received.length;

    callTransport(call)!.isolateAudio?.(true);
    expect(trackOf(call).enabled).toBe(false);
    expect(audio.paused).toBe(true);
    expect(invAfter(registrar, baseline)).toHaveLength(0);

    callTransport(call)!.isolateAudio?.(true);
    callTransport(call)!.isolateAudio?.(false);
    await settle();
    expect(trackOf(call).enabled).toBe(true);
    expect(audio.paused).toBe(false);
  });
});

describe('second call and swap', () => {
  it('places a second call while holding and isolating the first, and swaps between them', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const first = await openCall(device);
    await settle();
    const firstAudio = createdAudios[0]!;
    const baseline = registrar.received.length;

    const added = await device.connectAdditional({ params: { To: 'client:bob' } });
    expect(added.status).toBe('ok');
    const second = valueOf(added);
    await open(second);
    await settle();
    const secondAudio = createdAudios[1]!;

    expect(device.calls).toEqual([first, second]);
    expect(device.activeCalls).toEqual([second]);
    expect(device.heldCalls).toEqual([first]);
    expect(device.isBusy).toBe(true);
    expect(first.isOnHold()).toBe(true);
    expect(second.isOnHold()).toBe(false);
    expect(trackOf(first).enabled).toBe(false);
    expect(firstAudio.paused).toBe(true);
    expect(trackOf(second).enabled).toBe(true);
    expect(secondAudio.paused).toBe(false);
    const secondInvites = invAfter(registrar, baseline);
    expect(directions(secondInvites.find((m) => directions(m.body).includes('sendonly'))!.body)).toEqual(['sendonly']);

    const swapBaseline = registrar.received.length;
    expect(await device.swapCall(first)).toEqual({ status: 'ok' });
    await settle();
    expect(first.isOnHold()).toBe(false);
    expect(second.isOnHold()).toBe(true);
    expect(device.activeCalls).toEqual([first]);
    expect(device.heldCalls).toEqual([second]);
    expect(trackOf(first).enabled).toBe(true);
    expect(firstAudio.paused).toBe(false);
    expect(trackOf(second).enabled).toBe(false);
    expect(secondAudio.paused).toBe(true);
    const swapInvites = invAfter(registrar, swapBaseline);
    expect(swapInvites.some((m) => directions(m.body).includes('sendrecv'))).toBe(true);
    expect(swapInvites.some((m) => directions(m.body).includes('sendonly'))).toBe(true);

    const noopBaseline = registrar.received.length;
    expect(await device.swapCall(first)).toEqual({ status: 'ok' });
    expect(invAfter(registrar, noopBaseline)).toHaveLength(0);

    const [toSecond, toFirst] = [device.swapCall(second), device.swapCall(first)];
    await expect(toSecond).resolves.toEqual({ status: 'ok' });
    await expect(toFirst).resolves.toEqual({ status: 'ok' });
    expect(device.activeCalls).toEqual([first]);
    expect(device.heldCalls).toEqual([second]);
  });

  it('hands the media from one call to another with isolation', async () => {
    installAudio();
    const { device, registrar } = makeRig({}, { allowIncomingWhileBusy: true });
    const first = await openCall(device);
    const added = await device.connectAdditional({ params: { To: 'client:bob' } });
    const second = valueOf(added);
    await open(second);
    await settle();
    expect(device.activeCalls).toEqual([second]);

    expect(await device.handoffMedia(second, first)).toEqual({ status: 'ok' });
    await settle();
    expect(device.activeCalls).toEqual([first]);
    expect(device.heldCalls).toEqual([second]);
    expect(trackOf(first).enabled).toBe(true);
    expect(trackOf(second).enabled).toBe(false);

    await expect(device.handoffMedia(first, first)).rejects.toBeInstanceOf(InvalidArgumentError);
    const waiting = await pendingIncoming(device, registrar);
    await expect(device.handoffMedia(first, waiting)).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.swapCall(waiting)).rejects.toBeInstanceOf(InvalidStateError);
    waiting.ignore();
    second.disconnect();
    expect(second.status()).toBe('closed');
    await expect(device.handoffMedia(first, second)).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('resumes the held call when placing the second call fails', async () => {
    installAudio();
    const { device, transport } = makeRig();
    const first = await openCall(device);
    await settle();
    const audio = createdAudios[0]!;

    vi.spyOn(transport, 'connect').mockRejectedValueOnce(voiceMLError(ErrorCode.SignalingConnectionError));
    await expect(device.connectAdditional({ params: { To: 'client:bob' } })).rejects.toMatchObject({
      code: ErrorCode.SignalingConnectionError,
    });
    await settle();
    expect(device.calls).toEqual([first]);
    expect(first.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([first]);
    expect(trackOf(first).enabled).toBe(true);
    expect(audio.paused).toBe(false);

    const second = await device.connectAdditional({ params: { To: 'client:bob' } });
    expect(second.status).toBe('ok');
    const secondCall = valueOf(second);
    await open(secondCall);
    expect(device.activeCalls).toEqual([secondCall]);
    expect(device.heldCalls).toEqual([first]);
  });

  it('refuses a second call while another call is still being set up', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: 'CA' + '9'.repeat(32) };
    const first = await device.connect({ params: { To: 'client:bob' } });
    await settle();
    expect(first.status()).toBe('ringing');
    await expect(device.connectAdditional({ params: { To: 'client:carol' } })).rejects.toBeInstanceOf(InvalidStateError);
  });

  it('leaves the active call alone when the hold before a second call is refused', async () => {
    const { device, registrar } = makeRig();
    const first = await openCall(device);
    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };

    await expect(device.connectAdditional({ params: { To: 'client:bob' } })).rejects.toMatchObject({ code: ErrorCode.UnknownError });
    expect(device.calls).toEqual([first]);
    expect(first.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([first]);
    expect(registrar.received.filter((m) => !m.isResponse && m.method === 'BYE')).toHaveLength(0);
  });

  it('recovers when a held call or the active call ends remotely', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const first = await openCall(device);
    const firstDialog = outgoingDialog(registrar);
    const added = await device.connectAdditional({ params: { To: 'client:bob' } });
    const second = valueOf(added);
    await open(second);
    await settle();
    const secondDialog = outgoingDialog(registrar);

    remoteBye(registrar, secondDialog);
    await settle();
    expect(second.status()).toBe('closed');
    expect(device.calls).toEqual([first]);
    expect(device.activeCalls).toEqual([]);
    expect(device.heldCalls).toEqual([first]);
    expect(trackOf(first).enabled).toBe(false);
    await expect(device.swapCall(second)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(await device.swapCall(first)).toEqual({ status: 'ok' });
    await settle();
    expect(device.activeCalls).toEqual([first]);
    expect(device.heldCalls).toEqual([]);
    expect(trackOf(first).enabled).toBe(true);

    const again = await device.connectAdditional({ params: { To: 'client:bob' } });
    const third = valueOf(again);
    await open(third);
    await settle();
    remoteBye(registrar, firstDialog);
    await settle();
    expect(first.status()).toBe('closed');
    expect(device.calls).toEqual([third]);
    expect(device.activeCalls).toEqual([third]);
    expect(device.heldCalls).toEqual([]);
    expect(trackOf(third).enabled).toBe(true);
  });
});

describe('waiting and answering', () => {
  it('answers a waiting call while holding the active one', async () => {
    installAudio();
    const { device, registrar } = makeRig({}, { allowIncomingWhileBusy: true });
    const first = await openCall(device);
    await settle();
    const firstAudio = createdAudios[0]!;

    const waiting = await pendingIncoming(device, registrar);
    expect(waiting.status()).toBe('pending');
    expect(device.waitingCalls).toEqual([waiting]);
    expect(device.activeCalls).toEqual([first]);

    const answered = await device.answerWaiting(waiting);
    expect(answered).toEqual({ status: 'ok', value: waiting });
    await open(waiting);
    await settle();
    const waitingAudio = createdAudios[1]!;
    expect(device.waitingCalls).toEqual([]);
    expect(device.activeCalls).toEqual([waiting]);
    expect(device.heldCalls).toEqual([first]);
    expect(first.isOnHold()).toBe(true);
    expect(trackOf(first).enabled).toBe(false);
    expect(firstAudio.paused).toBe(true);
    expect(trackOf(waiting).enabled).toBe(true);
    expect(waitingAudio.paused).toBe(false);

    await expect(device.answerWaiting(waiting)).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.connect({ params: { To: 'client:bob' } })).rejects.toBeInstanceOf(InvalidStateError);

    const otherTransport = new FakeTransport();
    const other = new Device(TOKEN, { transport: otherTransport, logLevel: 'silent' });
    activeDevices.push(other);
    let foreign: Call | undefined;
    other.once('incoming', (call) => {
      foreign = call;
    });
    otherTransport.deliver();
    await expect(device.answerWaiting(foreign!)).rejects.toBeInstanceOf(InvalidArgumentError);
    foreign!.ignore();
  });

  it('leaves a call waiting while another is being set up, and answers it once that one is open', async () => {
    const transport = new FakeTransport();
    const capabilities: TransportCapabilities = { multiCall: true };
    Object.assign(transport, { capabilities });
    const device = new Device(TOKEN, { transport, logLevel: 'silent', allowIncomingWhileBusy: true });
    activeDevices.push(device);
    const placed = await device.connect();
    const media = transport.calls[0]!;
    const waitingMedia = transport.deliver();
    const [waiting] = device.waitingCalls;

    for (const status of ['connecting', 'ringing']) {
      expect(placed.status()).toBe(status);
      await expect(device.answerWaiting(waiting!)).rejects.toThrow('Another call is still being set up');
      media.ring(true);
    }
    expect(waiting!.status()).toBe('pending');
    expect(waitingMedia.accepted).toBe(0);
    expect(placed.status()).toBe('ringing');

    media.answer();
    expect(await device.answerWaiting(waiting!)).toEqual({ status: 'ok', value: waiting });
    waitingMedia.answer();
    expect(device.activeCalls).toEqual([waiting]);
    expect(device.heldCalls).toEqual([placed]);
  });

  it('leaves a call waiting, and the active call untouched, when the hold before answering fails', async () => {
    installAudio();
    const { device, registrar } = makeRig({}, { allowIncomingWhileBusy: true });
    const first = await openCall(device);
    await settle();
    const waiting = await pendingIncoming(device, registrar);
    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };

    await expect(device.answerWaiting(waiting)).rejects.toMatchObject({ code: ErrorCode.UnknownError });
    expect(waiting.status()).toBe('pending');
    expect(device.waitingCalls).toEqual([waiting]);
    expect(device.calls).toEqual([first, waiting]);
    expect(first.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([first]);
  });

  it('does not answer a call cancelled while the other call is being held', async () => {
    installAudio();
    const { device, registrar } = makeRig({}, { allowIncomingWhileBusy: true });
    const first = await openCall(device);
    await settle();
    const waiting = await pendingIncoming(device, registrar);
    const hold = first.hold.bind(first);
    vi.spyOn(first, 'hold').mockImplementation(async (onHold = true) => {
      await hold(onHold);
      if (onHold) {
        registrar.sendIncomingCancel();
      }
    });

    await expect(device.answerWaiting(waiting)).rejects.toBeInstanceOf(InvalidStateError);
    await settle();
    expect(waiting.status()).toBe('closed');
    expect(first.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([first]);
    expect(device.heldCalls).toEqual([]);
  });

  it('leaves accepted single-call behaviour unchanged: an incoming call while busy is ignored by default', async () => {
    const { device, registrar } = makeRig();
    const first = await openCall(device);
    registrar.sendIncomingInvite({ from: 'client:carol' });
    await settle();
    expect(device.calls).toEqual([first]);
    expect(device.waitingCalls).toEqual([]);
  });

  it('rejects answering a call that is not waiting or not this device\'s', async () => {
    const { device } = makeRig({}, { allowIncomingWhileBusy: true });
    const first = await openCall(device);
    await expect(device.answerWaiting(first)).rejects.toBeInstanceOf(InvalidStateError);

    const otherTransport = new FakeTransport();
    const other = new Device(TOKEN, { transport: otherTransport, logLevel: 'silent' });
    activeDevices.push(other);
    let foreign: Call | undefined;
    other.once('incoming', (call) => {
      foreign = call;
    });
    otherTransport.deliver();
    await expect(device.answerWaiting(foreign!)).rejects.toBeInstanceOf(InvalidArgumentError);
    foreign!.ignore();
  });
});

describe('consult, cancel, transfer and three-way', () => {
  it('consults on a held call, cancels the consultation and resumes the original', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const original = await openCall(device);
    await settle();
    const originalAudio = createdAudios[0]!;
    const baseline = registrar.received.length;

    const started = await device.consult(original, { params: { To: 'client:carol' } });
    expect(started.status).toBe('ok');
    const consultation = valueOf(started);
    await open(consultation);
    await settle();
    const consultAudio = createdAudios[1]!;

    expect(original.isOnHold()).toBe(true);
    expect(consultation.isOnHold()).toBe(false);
    expect(consultation.customParameters.get('To')).toBe('client:carol');
    expect(device.heldCalls).toEqual([original]);
    expect(device.activeCalls).toEqual([consultation]);
    expect(trackOf(original).enabled).toBe(false);
    expect(originalAudio.paused).toBe(true);
    expect(trackOf(consultation).enabled).toBe(true);
    expect(consultAudio.paused).toBe(false);
    expect(directions(invAfter(registrar, baseline).find((m) => directions(m.body).includes('sendonly'))!.body)).toEqual(['sendonly']);

    expect(await device.completeConsultTransfer(consultation)).toMatchObject({ status: 'unsupported' });
    expect(await device.startThreeWay(original, consultation)).toMatchObject({ status: 'unsupported' });
    expect(original.isOnHold()).toBe(true);
    expect(consultation.status()).toBe('open');

    const byeBaseline = registrar.received.length;
    expect(await device.cancelConsult(consultation)).toEqual({ status: 'ok' });
    await settle();
    expect(consultation.status()).toBe('closed');
    expect(original.isOnHold()).toBe(false);
    expect(device.calls).toEqual([original]);
    expect(device.activeCalls).toEqual([original]);
    expect(device.heldCalls).toEqual([]);
    expect(trackOf(original).enabled).toBe(true);
    expect(originalAudio.paused).toBe(false);
    expect(registrar.received.slice(byeBaseline).some((m) => !m.isResponse && m.method === 'BYE')).toBe(true);

    await expect(device.cancelConsult(consultation)).rejects.toBeInstanceOf(InvalidStateError);
  });

  it('resumes the original when the consultation call ends remotely first', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const original = await openCall(device);
    const started = await device.consult(original, { params: { To: 'client:carol' } });
    const consultation = valueOf(started);
    await open(consultation);
    const consultDialog = outgoingDialog(registrar);

    remoteBye(registrar, consultDialog);
    await settle();
    expect(consultation.status()).toBe('closed');
    expect(original.isOnHold()).toBe(true);
    expect(await device.cancelConsult(consultation)).toEqual({ status: 'ok' });
    await settle();
    expect(original.isOnHold()).toBe(false);
    expect(device.activeCalls).toEqual([original]);
    expect(trackOf(original).enabled).toBe(true);
  });

  it('ends the consultation when the original ended remotely during it', async () => {
    installAudio();
    const { device, registrar } = makeRig();
    const original = await openCall(device);
    const originalDialog = outgoingDialog(registrar);
    const started = await device.consult(original, { params: { To: 'client:carol' } });
    const consultation = valueOf(started);
    await open(consultation);

    remoteBye(registrar, originalDialog);
    await settle();
    expect(original.status()).toBe('closed');
    expect(device.heldCalls).toEqual([]);
    expect(device.activeCalls).toEqual([consultation]);
    expect(await device.cancelConsult(consultation)).toEqual({ status: 'ok' });
    await settle();
    expect(consultation.status()).toBe('closed');
    expect(device.calls).toEqual([]);
    expect(device.isBusy).toBe(false);
  });

  it('does not keep a consultation that ended without cancelConsult()', async () => {
    const transport = new FakeTransport();
    const capabilities: TransportCapabilities = { multiCall: true };
    Object.assign(transport, { capabilities });
    const device = new Device(TOKEN, { transport, logLevel: 'silent' });
    activeDevices.push(device);
    const original = await device.connect();
    transport.calls[0]!.answer();

    // In a function of its own, so that no variable here holds the call.
    const consultation = await (async () => {
      const call = valueOf(await device.consult(original));
      transport.calls[1]!.answer();
      call.disconnect();
      return new WeakRef(call);
    })();
    // The transport of the test lists its calls; a real one lets them go.
    transport.calls.splice(1);

    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    await vi.waitFor(() => {
      collect();
      // Not the call itself, which the failed expectation would hold.
      expect(consultation.deref() === undefined).toBe(true);
    });
    expect(original.status()).toBe('open');
  });

  it('resumes the original when the consultation cannot be placed', async () => {
    installAudio();
    const { device, transport } = makeRig();
    const original = await openCall(device);
    await settle();
    const audio = createdAudios[0]!;

    vi.spyOn(transport, 'connect').mockRejectedValueOnce(voiceMLError(ErrorCode.SignalingConnectionError));
    await expect(device.consult(original, { params: { To: 'client:carol' } })).rejects.toMatchObject({
      code: ErrorCode.SignalingConnectionError,
    });
    await settle();
    expect(original.isOnHold()).toBe(false);
    expect(device.calls).toEqual([original]);
    expect(device.activeCalls).toEqual([original]);
    expect(trackOf(original).enabled).toBe(true);
    expect(audio.paused).toBe(false);
  });

  it('refuses consult and swap validation on unusable calls', async () => {
    const { device } = makeRig();
    const first = await openCall(device);
    await expect(device.connect({ params: { To: 'client:bob' } })).rejects.toBeInstanceOf(InvalidStateError);
    first.disconnect();
    expect(first.status()).toBe('closed');
    await expect(device.consult(first, { params: { To: 'client:carol' } })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(device.swapCall(first)).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});

describe('device handoff', () => {
  function makeHandoffRig() {
    const registrar = new FakeRegistrar(DOMAIN);
    const callSid = 'CA' + '7'.repeat(32);
    registrar.script.inviteBehavior = {
      mode: 'answer',
      callSid,
      accountSid: 'AC' + '8'.repeat(32),
      answerReconnect: 'handoff-secret',
    };
    const source = makeRig({}, {}, TOKEN, { registrar });
    const target = makeRig({}, {}, TOKEN, { registrar });
    return { registrar, source: source.device, target: target.device, callSid };
  }

  it('hands an open call to another Device through the reconnect token, isolating the source', async () => {
    installAudio();
    const { registrar, source, target, callSid } = makeHandoffRig();
    const original = await openCall(source);
    await settle();
    const sourceAudio = createdAudios[0]!;
    const originalDialog = outgoingDialog(registrar);
    expect(original.connectToken).toEqual(expect.any(String));
    const baseline = registrar.received.length;

    const handoff = await source.handoffCall(original, target);
    expect(handoff.status).toBe('ok');
    const handed = valueOf(handoff);
    await open(handed);
    await settle();
    expect(handed.parameters.CallSid).toBe(callSid);
    expect(handed.customParameters.get('To')).toBe('+18005550123');
    expect(source.calls).toEqual([original]);
    expect(source.heldCalls).toEqual([]);
    expect(trackOf(original).enabled).toBe(false);
    expect(sourceAudio.paused).toBe(true);
    expect(target.activeCalls).toEqual([handed]);
    expect(handed.isOnHold()).toBe(false);

    const takeover = invAfter(registrar, baseline).find((m) => headerOf(m, 'x-voiceml-reconnect') !== undefined);
    expect(takeover).toBeDefined();
    expect(headerOf(takeover!, 'x-voiceml-reconnect')).toBe(`${callSid}:handoff-secret`);

    // The platform ends the old dialog; the target call keeps the audio.
    remoteBye(registrar, originalDialog);
    await settle();
    expect(original.status()).toBe('closed');
    expect(source.calls).toEqual([]);
    expect(source.activeCalls).toEqual([]);
    expect(target.calls).toEqual([handed]);
    expect(handed.status()).toBe('open');
  });

  it('restores the source audio when the target refuses the handoff', async () => {
    installAudio();
    const { source, target } = makeHandoffRig();
    const original = await openCall(source);
    await settle();
    const sourceAudio = createdAudios[0]!;
    vi.spyOn(target, 'connect').mockRejectedValueOnce(voiceMLError(ErrorCode.ReconnectAttempt));

    await expect(source.handoffCall(original, target)).rejects.toMatchObject({ code: ErrorCode.ReconnectAttempt });
    await settle();
    expect(original.status()).toBe('open');
    expect(trackOf(original).enabled).toBe(true);
    expect(sourceAudio.paused).toBe(false);
    expect(source.activeCalls).toEqual([original]);
  });

  it('restores the source audio when the target call ends before it opens', async () => {
    installAudio();
    const { registrar, source, target } = makeHandoffRig();
    const original = await openCall(source);
    await settle();
    const sourceAudio = createdAudios[0]!;
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: 'CA' + '6'.repeat(32) };

    const handing = source.handoffCall(original, target);
    await settle();
    expect(target.calls).toHaveLength(1);
    expect(target.calls[0]!.status()).toBe('ringing');
    expect(trackOf(original).enabled).toBe(false);
    expect(sourceAudio.paused).toBe(true);
    registrar.rejectRingingCall();
    await expect(handing).rejects.toMatchObject({ code: ErrorCode.BusyHere });
    await settle();
    expect(original.status()).toBe('open');
    expect(trackOf(original).enabled).toBe(true);
    expect(sourceAudio.paused).toBe(false);
  });

  it('rejects with the refusal of the microphone, which the target call raises after its disconnect', async () => {
    installAudio();
    const { registrar, source } = makeHandoffRig();
    const original = await openCall(source);
    await settle();
    const refusal = new DOMException('Permission denied', 'NotAllowedError');
    vi.stubGlobal('navigator', { userAgent: '', mediaDevices: { getUserMedia: () => Promise.reject(refusal) } });
    vi.stubGlobal('MediaStream', class {
      getTracks = (): [] => [];
      getAudioTracks = (): [] => [];
    });
    vi.stubGlobal('RTCPeerConnection', class extends EventTarget {
      close(): void {}
      getReceivers = (): [] => [];
      getSenders = (): [] => [];
    });
    // The SDK's own media handler, which opens the microphone.
    const target = makeRig({ sessionDescriptionHandlerFactory: undefined }, {}, TOKEN, { registrar }).device;

    await expect(source.handoffCall(original, target)).rejects.toMatchObject({
      code: ErrorCode.MicrophonePermissionDenied,
      originalError: refusal,
    });
    expect(target.calls).toEqual([]);
    expect(original.status()).toBe('open');
    expect(trackOf(original).enabled).toBe(true);
  });

  it('rejects unusable target devices, calls and missing credentials, and reports an unsupported target', async () => {
    installAudio();
    const { source, target } = makeHandoffRig();
    const original = await openCall(source);
    await settle();

    await expect(source.handoffCall(original, source)).rejects.toBeInstanceOf(InvalidArgumentError);
    const destroyed = new Device(TOKEN, { transport: new FakeTransport(), logLevel: 'silent' });
    activeDevices.push(destroyed);
    destroyed.destroy();
    await expect(source.handoffCall(original, destroyed)).rejects.toBeInstanceOf(InvalidStateError);

    const unsupportedTarget = new Device(TOKEN, { transport: new FakeTransport(), logLevel: 'silent' });
    activeDevices.push(unsupportedTarget);
    expect(await source.handoffCall(original, unsupportedTarget)).toMatchObject({ status: 'unsupported' });

    const targetBusy = await target.connect({ params: { To: 'client:bob' } });
    await open(targetBusy);
    await expect(source.handoffCall(original, target)).rejects.toBeInstanceOf(InvalidStateError);
    await settle();
    expect(trackOf(original).enabled).toBe(true);

    const noTokenRegistrar = new FakeRegistrar(DOMAIN);
    noTokenRegistrar.script.inviteBehavior = { mode: 'answer', callSid: 'CA' + '5'.repeat(32) };
    const noToken = makeRig({}, {}, TOKEN, { registrar: noTokenRegistrar });
    const plain = await openCall(noToken.device);
    expect(plain.connectToken).toBeUndefined();
    await expect(noToken.device.handoffCall(plain, target)).rejects.toBeInstanceOf(InvalidStateError);

    original.disconnect();
    await expect(source.handoffCall(original, target)).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
