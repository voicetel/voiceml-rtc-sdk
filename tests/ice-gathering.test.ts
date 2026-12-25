// ICE gathering through its whole call lifecycle: before and after the answer,
// through a restart, and after the call has ended.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { RuntimeSessionDescriptionHandler } from '../src/sip/runtime-session-description-handler.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const activeDevices: Device[] = [];

type CandidateListener = (event?: RTCPeerConnectionIceEvent) => void;

async function flush(turns = 60): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.challengeInvite = false;
  const baseFactory = registrar.sdhFactory();
  let candidateListener: CandidateListener | undefined;
  const factory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = baseFactory(session, options);
    const connection = (sdh as unknown as { peerConnection: RTCPeerConnection }).peerConnection as unknown as {
      addEventListener(event: string, listener: CandidateListener): void;
    };
    const add = connection.addEventListener.bind(connection);
    connection.addEventListener = (event, listener) => {
      if (event === 'icecandidate') {
        candidateListener = listener;
      }
      add(event, listener);
    };
    return sdh;
  };
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    sip: {
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: factory,
    },
  });
  activeDevices.push(device);

  const emitCandidate = (candidate: RTCIceCandidate | null): void => {
    if (!candidateListener) {
      throw new Error('The call has not wired its ICE candidate listener');
    }
    candidateListener({ candidate } as RTCPeerConnectionIceEvent);
  };
  const restarts = (): number =>
    registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length - 1;
  return { registrar, device, emitCandidate, restarts };
}

async function openCall() {
  const rig = makeRig();
  const call = await rig.device.connect({ params: { To: '+18005550123' } });
  await flush();
  expect(call.status()).toBe('open');
  return { ...rig, call, ice: rig.registrar.sdhs[0].fakePeerConnection };
}

async function ringingCall() {
  const rig = makeRig();
  rig.registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: 180, ringWithSdp: false };
  const call = await rig.device.connect({ params: { To: '+18005550123' } });
  await flush();
  expect(call.status()).toBe('ringing');
  const ice = rig.registrar.sdhs[0].fakePeerConnection;

  const answer = async (): Promise<void> => {
    const invite = rig.registrar.received.find((message) => !message.isResponse && message.method === 'INVITE')!;
    const { lastOutgoingDialog } = rig.registrar as unknown as { lastOutgoingDialog: { toHeader: string } };
    const sdp = SAMPLE_ANSWER_SDP;
    rig.registrar.activeTransport!.onMessage!(
      [
        'SIP/2.0 200 OK',
        ...invite.headers.via.map((via) => `Via: ${via}`),
        `From: ${headerOf(invite, 'from')}`,
        `To: ${lastOutgoingDialog.toHeader}`,
        `Call-ID: ${headerOf(invite, 'call-id')}`,
        `CSeq: ${headerOf(invite, 'cseq')}`,
        `Contact: <sip:edge@${DOMAIN};transport=ws>`,
        'Content-Type: application/sdp',
        `Content-Length: ${Buffer.byteLength(sdp)}`,
        '',
        sdp,
      ].join('\r\n'),
    );
    await flush();
  };
  return { ...rig, call, ice, answer };
}

function watch(call: Call): string[] {
  const events: string[] = [];
  call.on('reconnecting', () => events.push('reconnecting'));
  call.on('reconnected', () => events.push('reconnected'));
  call.on('error', () => events.push('error'));
  return events;
}

afterEach(() => {
  activeDevices.splice(0).forEach((device) => device.destroy());
  vi.useRealTimers();
});

describe('the ICE gathering timer in the browser media handler', () => {
  class ProbeHandler extends RuntimeSessionDescriptionHandler {
    wait(restart = false, timeout = 0): Promise<void> {
      return this.waitForIceGatheringComplete(restart, timeout);
    }
  }

  function makeHandler(iceGatheringState: RTCIceGatheringState = 'gathering') {
    const logger = { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), log: vi.fn() };
    const stream = { getTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
    const connection = {
      iceGatheringState,
      signalingState: 'stable',
      connectionState: 'new',
      getSenders: () => [],
      getReceivers: () => [],
      close: vi.fn(),
    } as unknown as RTCPeerConnection;
    const runtime = {
      createStream: () => ({ ...stream }) as unknown as MediaStream,
      createPeerConnection: () => connection,
    };
    const handler = new ProbeHandler(
      logger as unknown as ConstructorParameters<typeof RuntimeSessionDescriptionHandler>[0],
      async () => stream,
      undefined,
      runtime as unknown as ConstructorParameters<typeof RuntimeSessionDescriptionHandler>[3],
    );
    return { handler, logger };
  }

  it('clears the superseded wait timer so it cannot resolve the newer wait early', async () => {
    vi.useFakeTimers();
    const { handler } = makeHandler();
    const first = handler.wait(false, 1_000);
    const second = handler.wait(false, 5_000);
    await expect(first).rejects.toThrow('Promise superseded.');

    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(true);
  });

  it('clears the timer and rejects a pending wait when the handler closes', async () => {
    vi.useFakeTimers();
    const { handler, logger } = makeHandler();
    const pending = handler.wait(false, 1_000);
    handler.close();
    expect(vi.getTimerCount()).toBe(0);
    await expect(pending).rejects.toThrow('Peer connection closed.');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('rejects a wait with no timeout when the handler closes', async () => {
    vi.useFakeTimers();
    const { handler } = makeHandler();
    const pending = handler.wait(false, 0);
    handler.close();
    await expect(pending).rejects.toThrow('Peer connection closed.');
  });
});

describe('ICE gathering before the answer', () => {
  it.each(['completion', 'timeout'] as const)('remembers a %s failure and recovers once the dialog opens', async (kind) => {
    vi.useFakeTimers();
    const { call, ice, answer, restarts } = await ringingCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    if (kind === 'completion') {
      ice.setIceGatheringState('complete');
    } else {
      await vi.advanceTimersByTimeAsync(15_000);
    }
    await flush();

    // There is no established dialog to re-INVITE yet.
    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('ringing');

    await answer();
    expect(events).toEqual(['reconnecting']);
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('reconnecting');
  });

  it('replays a pending invitation failure after accept establishes its dialog', async () => {
    vi.useFakeTimers();
    const { registrar, device } = makeRig();
    await device.register();
    let call: Call | undefined;
    device.on('incoming', (incoming) => (call = incoming));
    registrar.sendIncomingInvite();
    await flush();
    if (!call) {
      throw new Error('The incoming call did not arrive');
    }
    const events = watch(call);

    // The fake invitation creates its media handler synchronously in accept,
    // before the answer's asynchronous description work settles.
    call.accept();
    const ice = registrar.sdhs[0].fakePeerConnection;
    ice.setIceGatheringState('gathering');
    ice.setIceGatheringState('complete');
    expect(events).toEqual([]);
    await flush();
    expect(events).toEqual(['reconnecting']);
    expect(registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE')).toHaveLength(1);
    expect(call.status()).toBe('reconnecting');
  });

  it('joins the connection-failure restart rather than replaying a second recovery', async () => {
    vi.useFakeTimers();
    const { call, ice, answer, restarts } = await ringingCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    ice.setIceGatheringState('complete');
    ice.setIceConnectionState('failed');

    await answer();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(events).toEqual(['reconnecting']);
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('reconnecting');
  });

  it('does not replay a failure that media connection has already resolved', async () => {
    vi.useFakeTimers();
    const { call, ice, answer, restarts } = await ringingCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    await vi.advanceTimersByTimeAsync(15_000);
    ice.setIceConnectionState('connected');

    await answer();
    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
  });

  it('forgets a pending failure and its timer when the ringing call ends', async () => {
    vi.useFakeTimers();
    const { call, ice, restarts } = await ringingCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    await vi.advanceTimersByTimeAsync(15_000);

    call.disconnect();
    await flush();
    expect(call.status()).toBe('closed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
  });
});

describe('ICE candidate completion', () => {
  it('treats a null candidate as the end, not as a candidate', async () => {
    vi.useFakeTimers();
    const { call, ice, emitCandidate, restarts } = await openCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    emitCandidate(null);
    ice.setIceGatheringState('complete');
    await flush();

    expect(events).toEqual(['reconnecting']);
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('reconnecting');
  });

  it('accepts a real candidate, including when the end notification follows it', async () => {
    vi.useFakeTimers();
    const { call, ice, emitCandidate, restarts } = await openCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    emitCandidate({ candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host' } as RTCIceCandidate);
    emitCandidate(null);
    ice.setIceGatheringState('complete');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');
  });
});

describe('ICE gathering timer cleanup', () => {
  it('does not restart connected media when an old gathering deadline passes', async () => {
    vi.useFakeTimers();
    const { call, ice, restarts } = await openCall();
    const events = watch(call);
    ice.setIceGatheringState('gathering');
    ice.setIceConnectionState('connected');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual([]);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');
  });

  it('cancels the restart cycle gathering deadline when its media recovers', async () => {
    vi.useFakeTimers();
    const { call, ice, restarts } = await openCall();
    const events = watch(call);
    ice.setIceConnectionState('failed');
    await flush();
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('reconnecting');

    ice.setIceGatheringState('gathering');
    ice.setIceConnectionState('checking');
    ice.setIceConnectionState('connected');
    await flush();
    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(call.status()).toBe('open');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(restarts()).toBe(1);
  });

  it('cancels a gathering deadline during terminal cleanup of a restart', async () => {
    vi.useFakeTimers();
    const { call, ice, restarts } = await openCall();
    const events = watch(call);
    ice.setIceConnectionState('failed');
    await flush();
    ice.setIceGatheringState('gathering');
    expect(restarts()).toBe(1);

    call.disconnect();
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual(['reconnecting']);
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('closed');
  });
});
