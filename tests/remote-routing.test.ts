// What a call plays on each of its outputs while the remote processor is
// added, removed and replaced: every output plays one and the same stream,
// as 's single _masterAudio feeds them all, and never a stopped one.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

interface Element {
  paused: boolean;
  srcObject: unknown;
  sinkId: string;
  play: () => Promise<void>;
  pause: () => void;
  setSinkId: (id: string) => Promise<void>;
}

/** A document whose created elements the test can read; `holdSink` makes a device's setSinkId wait for the test. */
function stubDocument(holdSink?: string) {
  const elements: Element[] = [];
  const heldSinks: Array<() => void> = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const el: Element = {
        paused: false,
        srcObject: null,
        sinkId: '',
        play: async () => undefined,
        pause: () => undefined,
        setSinkId: (id: string) => {
          el.sinkId = id;
          return id === holdSink ? new Promise<void>((resolve) => heldSinks.push(resolve)) : Promise.resolve();
        },
      };
      elements.push(el);
      return el;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  return { elements, heldSinks };
}

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport });
  devices.push(device);
  return { transport, device, registrar };
}

const makeStream = (id: string): MediaStream => ({
  id,
  active: true,
  getAudioTracks: () => [],
  getTracks: () => [],
}) as unknown as MediaStream;

/** A processor answer the test settles. */
function deferred() {
  let resolve!: (stream: MediaStream) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<MediaStream>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function openOutgoing(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+18005550123' } });
  await waitForOpen(call);
  await flushMicrotasks();
  return call;
}

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
});

describe('remote audio routing over several outputs', () => {
  it('plays the processed stream on every output when the processor was set before the call', async () => {
    const { transport, device } = makeRig();
    const { elements } = stubDocument();
    await transport.useOutputs(['speaker', 'speaker2']);
    const answer = deferred();
    transport.remoteStreamProcessor = () => answer.promise;

    const call = await openOutgoing(device);
    expect(elements.map((each) => each.sinkId)).toEqual(['speaker', 'speaker2']);
    const raw = elements[0].srcObject;
    expect(raw).not.toBeNull();

    const processed = makeStream('processed');
    answer.resolve(processed);
    await flushMicrotasks();
    expect(elements.map((each) => each.srcObject)).toEqual([processed, processed]);

    call.disconnect();
  });

  it('plays the processed stream on an output added while the processing was in flight', async () => {
    const { transport, device } = makeRig();
    const { elements, heldSinks } = stubDocument('speaker2');
    const answer = deferred();
    transport.remoteStreamProcessor = () => answer.promise;
    const call = await openOutgoing(device);
    expect(elements).toHaveLength(1);

    // The second speaker is still choosing its sink when the processing lands.
    const added = transport.useOutputs(['', 'speaker2']);
    await flushMicrotasks();
    expect(elements).toHaveLength(2);
    expect(heldSinks).toHaveLength(1);
    const processed = makeStream('processed');
    answer.resolve(processed);
    await flushMicrotasks();
    expect(elements[0].srcObject).toBe(processed);

    heldSinks[0]();
    await added;
    expect(elements[1].srcObject).toBe(processed);

    call.disconnect();
  });
});

describe('a reroute on an ended call', () => {
  it('processes nothing once the call has closed, before its media is cleaned up', async () => {
    const { transport, device, registrar } = makeRig();
    stubDocument();
    await device.register();
    let incoming: Call | undefined;
    device.on('incoming', (call) => {
      incoming = call;
    });
    registrar.sendIncomingInvite({ callSid: 'CA66666666666666666666666666666666' });
    await flushMicrotasks();
    incoming!.accept();
    await waitForOpen(incoming!);
    await flushMicrotasks();

    const live = (transport as unknown as {
      calls: Set<{ on(event: 'closed', listener: () => void): void; rerouteRemoteAudio(): Promise<void> }>;
    }).calls.values().next().value!;
    const processor = vi.fn(async (stream: MediaStream) => stream);
    let rerouted: Promise<void> | undefined;
    // A remote BYE closes the call before sip.js tears its session down: a
    // processor added in that window must not start a pipeline for it.
    live.on('closed', () => {
      transport.remoteStreamProcessor = processor;
      rerouted = live.rerouteRemoteAudio();
    });
    registrar.sendRemoteBye('incoming');
    await flushMicrotasks();

    expect(incoming!.status()).toBe('closed');
    expect(rerouted).toBeDefined();
    await rerouted;
    expect(processor).not.toHaveBeenCalled();
  });
});

describe('replacing the remote processor', () => {
  // As AudioHelper does: removal destroys the processed stream at once and
  // reroutes, and the addition that follows reroutes again in the same turn.
  async function processedCall() {
    const { transport, device } = makeRig();
    const { elements } = stubDocument();
    await transport.useOutputs(['speaker', 'speaker2']);
    const first = makeStream('first');
    transport.remoteStreamProcessor = () => Promise.resolve(first);
    const call = await openOutgoing(device);
    const raw = (transport as unknown as { calls: Set<{ getRemoteStream(): MediaStream | undefined }> })
      .calls.values().next().value!.getRemoteStream();
    expect(raw).toBeDefined();
    expect(elements.map((each) => each.srcObject)).toEqual([first, first]);
    return { transport, call, elements, raw, first };
  }

  it('plays the raw stream when the replacement processor fails', async () => {
    const { transport, call, elements, raw, first } = await processedCall();

    transport.remoteStreamProcessor = undefined;
    const removed = transport.rerouteRemote();
    transport.remoteStreamProcessor = () => Promise.reject(new Error('no model'));
    const added = transport.rerouteRemote();
    await Promise.all([removed, added]);
    await flushMicrotasks();

    expect(elements.map((each) => each.srcObject)).toEqual([raw, raw]);
    expect(elements.some((each) => each.srcObject === first)).toBe(false);

    call.disconnect();
  });

  it('plays the raw stream while a slow replacement processor works, then its result', async () => {
    const { transport, call, elements, raw, first } = await processedCall();

    transport.remoteStreamProcessor = undefined;
    void transport.rerouteRemote();
    const answer = deferred();
    transport.remoteStreamProcessor = () => answer.promise;
    void transport.rerouteRemote();
    await flushMicrotasks();
    // The first processor's stream is destroyed: nothing is left on it.
    expect(elements.map((each) => each.srcObject)).toEqual([raw, raw]);
    expect(elements.some((each) => each.srcObject === first)).toBe(false);

    const second = makeStream('second');
    answer.resolve(second);
    await flushMicrotasks();
    expect(elements.map((each) => each.srcObject)).toEqual([second, second]);

    call.disconnect();
  });
});
