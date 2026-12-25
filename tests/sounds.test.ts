// The sounds down to the audio element: what is played, where and for how long.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { DeviceOptions } from '../src/device.js';
import { voiceMLError } from '../src/errors.js';
import { FakeTransport, FakeTransportCall, tokenExpiringAt } from './helpers/fake-transport.js';

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** What is heard: each start and stop of an element that is not muted. */
let heard: string[];
/** Each muted play, as the priming that lets a browser play the sound later. */
let primed: string[];
let elements: FakeAudio[];
let refuse: Error | undefined;
let deferPlays: boolean;
let pendingPlays: Array<() => void>;

class FakeAudio {
  muted = false;
  loop = false;
  currentTime = 0;
  paused = true;
  sinkId = '';
  constructor(readonly url: string) {
    elements.push(this);
  }
  async setSinkId(id: string): Promise<void> {
    this.sinkId = id;
  }
  async play(): Promise<void> {
    if (deferPlays && !this.muted) {
      await new Promise<void>((resolve) => pendingPlays.push(resolve));
    }
    if (refuse && !this.muted) throw refuse;
    this.paused = false;
    if (this.muted) primed.push(`prime ${nameOf(this)}`);
    else heard.push(`play ${nameOf(this)}${this.loop ? ' looped' : ''}`);
  }
  pause(): void {
    if (!this.paused && !this.muted) heard.push(`stop ${nameOf(this)}`);
    this.paused = true;
  }
}

// The three built-in sounds are told apart by the order they are made in.
function nameOf(element: FakeAudio): string {
  if (!element.url.startsWith('data:')) return element.url;
  const urls = [...new Set(elements.map(({ url }) => url).filter((url) => url.startsWith('data:')))];
  return ['incoming', 'outgoing', 'disconnect'][urls.indexOf(element.url)] ?? 'digit';
}

let tones: number[][];
let constructions: number;
let resumptions: number;
let gains: Array<{ disconnected: boolean }>;
let oscillators: Array<{ stopTimes: number[]; disconnected: boolean; end: () => void }>;
const contexts: FakeAudioContext[] = [];

class FakeAudioContext {
  state: AudioContextState = 'suspended';
  currentTime = 0;
  destination = {};
  constructor() {
    constructions += 1;
    contexts.push(this);
  }
  async resume(): Promise<void> {
    resumptions += 1;
    this.state = 'running';
  }
  createGain() {
    tones.push([]);
    const state = { disconnected: false };
    gains.push(state);
    return { gain: { value: 1 }, connect: () => undefined, disconnect: () => { state.disconnected = true; } };
  }
  createOscillator() {
    const pair = tones.at(-1)!;
    let ended = (): void => undefined;
    const state = { stopTimes: [] as number[], disconnected: false, end: () => ended() };
    oscillators.push(state);
    const frequency = { set value(hertz: number) { pair.push(hertz); } };
    return {
      frequency,
      connect: () => undefined,
      disconnect: () => { state.disconnected = true; },
      start: () => undefined,
      stop: (when = this.currentTime) => { state.stopTimes.push(when); },
      addEventListener: (name: string, listener: () => void) => {
        if (name === 'ended') ended = listener;
      },
    };
  }
}

const devices: Device[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  heard = [];
  primed = [];
  elements = [];
  tones = [];
  constructions = 0;
  resumptions = 0;
  gains = [];
  oscillators = [];
  deferPlays = false;
  pendingPlays = [];
  contexts.forEach((context) => {
    context.state = 'suspended';
  });
  refuse = undefined;
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('HTMLAudioElement', FakeAudio);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: async () => [
        { kind: 'audiooutput', deviceId: 'default', label: 'Default' },
        { kind: 'audiooutput', deviceId: 'desk', label: 'Desk speaker' },
        { kind: 'audiooutput', deviceId: 'headset', label: 'Headset' },
      ],
    },
  });
});

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

class AudibleTransport extends FakeTransport {
  async useInput(): Promise<void> {}
  async useOutputs(): Promise<void> {}
}

async function makeRig(options: DeviceOptions = {}) {
  const transport = new AudibleTransport();
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport, logLevel: 'silent', ...options });
  devices.push(device);
  await device.register();
  await tick();

  const arrive = async (): Promise<{ call: Call; media: FakeTransportCall }> => {
    const media = new FakeTransportCall({ CallSid: `CA${elements.length}` });
    const arrived = new Promise<Call>((resolve) => device.once('incoming', resolve));
    transport.emit('incoming', media);
    const call = await arrived;
    await tick();
    return { call, media };
  };
  const place = async (): Promise<{ call: Call; media: FakeTransportCall }> => {
    const call = await device.connect({ params: { To: 'bob' } });
    return { call, media: transport.calls.at(-1)! };
  };
  const open = async (media: FakeTransportCall): Promise<void> => {
    media.emit('open');
    await tick();
  };
  return { transport, device, arrive, place, open };
}

describe('an incoming call', () => {
  it('rings until it is connected, and a sound tells when it ends', async () => {
    const { arrive, open } = await makeRig();
    const { call, media } = await arrive();
    expect(heard).toEqual(['play incoming looped']);

    call.accept();
    await tick();
    // The ringtone keeps going until the audio is connected.
    expect(heard).toHaveLength(1);
    await open(media);
    expect(heard).toEqual(['play incoming looped', 'stop incoming']);

    call.disconnect();
    await tick();
    expect(heard.slice(2)).toEqual(['play disconnect']);
  });

  it('is still followed by the device once the application has removed every listener of the call', async () => {
    const { device, arrive, open } = await makeRig();
    const errors: unknown[][] = [];
    device.on('error', (...args) => errors.push(args));
    const { call, media } = await arrive();
    call.removeAllListeners();

    call.accept();
    await open(media);
    expect(heard).toEqual(['play incoming looped', 'stop incoming']);

    call.mute(true);
    expect(device.audio?.muted).toBe(true);
    call.mute(false);
    expect(device.audio?.muted).toBe(false);

    const refusal = voiceMLError(20104);
    media.emit('error', refusal);
    expect(errors).toEqual([[refusal, call]]);
  });

  it.each<[string, (call: Call, media: FakeTransportCall) => void]>([
    ['reject()', (call) => call.reject()],
    ['ignore()', (call) => call.ignore()],
    ['the caller who gives up', (_, media) => media.emit('closed', { cause: 'cancel' })],
  ])('is silenced by %s, with no sound for its end', async (_, end) => {
    const { arrive } = await makeRig();
    const { call, media } = await arrive();
    end(call, media);
    await tick();

    expect(heard).toEqual(['play incoming looped', 'stop incoming']);
  });

  it('is silenced when the connection is lost, for nobody can say that the caller gave up', async () => {
    const { transport, arrive } = await makeRig();
    await arrive();
    transport.emit('unregistered');
    await tick();

    expect(heard).toEqual(['play incoming looped', 'stop incoming']);
  });

  it('is silenced by destroy(), and by placing another', async () => {
    const first = await makeRig();
    await first.arrive();
    first.device.destroy();
    await tick();
    expect(heard).toEqual(['play incoming looped', 'stop incoming']);

    heard.length = 0;
    const second = await makeRig();
    await second.arrive();
    await second.place();
    await tick();
    expect(heard).toEqual(['play incoming looped', 'stop incoming']);
  });

  it('keeps a new ring playing when an older pending play resolves after it', async () => {
    const { device, arrive } = await makeRig();
    deferPlays = true;
    const first = await arrive();
    first.call.reject();
    await arrive();
    expect(pendingPlays).toHaveLength(2);
    const [old, current] = pendingPlays;

    current();
    await tick();
    const ringtone = elements.find((element) => nameOf(element) === 'incoming')!;
    expect(ringtone.paused).toBe(false);
    old();
    await tick();

    expect(ringtone.paused).toBe(false);
    device.destroy();
    expect(ringtone.paused).toBe(true);
  });

  it('goes on ringing while another one is still arriving', async () => {
    const { arrive } = await makeRig();
    const first = await arrive();
    const second = await arrive();
    heard.length = 0;
    first.call.reject();
    await tick();
    expect(heard).toEqual([]);
    second.call.reject();
    await tick();
    expect(heard).toEqual(['stop incoming']);
  });

  it('stops ringing when one of two arriving calls is taken', async () => {
    const { arrive, open } = await makeRig();
    const first = await arrive();
    const second = await arrive();
    heard.length = 0;
    second.call.accept();
    await tick();
    await open(second.media);
    // The other call is still arriving and can be taken, but the ringtone
    // is over: a call taken or ignored stops it, whichever others are
    // pending — only a call that ends unanswered rings on for them.
    expect(first.call.status()).toBe('pending');
    expect(heard).toEqual(['stop incoming']);
    first.call.reject();
    await tick();
    expect(heard).toEqual(['stop incoming']);
  });

  it('does not ring during a call', async () => {
    const { place, open, arrive } = await makeRig({ allowIncomingWhileBusy: true });
    const { media } = await place();
    await open(media);
    heard.length = 0;
    await arrive();

    expect(heard).toEqual([]);
  });

  it('that is answered at once from the event does not ring on', async () => {
    const { device, transport } = await makeRig();
    const media = new FakeTransportCall();
    device.once('incoming', (call) => {
      call.accept();
      media.emit('open');
    });
    transport.emit('incoming', media);
    await tick(10_000);

    expect(heard.filter((each) => each.startsWith('play')).length).toBe(heard.filter((each) => each.startsWith('stop')).length);
    expect(elements.every(({ paused }) => paused)).toBe(true);
  });
});

describe('a call that is placed', () => {
  it('has a sound when it is connected, and one when it ends', async () => {
    const { place, open } = await makeRig();
    const { media } = await place();
    media.emit('ringing', false);
    await tick();
    expect(heard).toEqual([]);

    await open(media);
    expect(heard).toEqual(['play outgoing']);
    media.emit('closed', { cause: 'hangup' });
    await tick();
    expect(heard).toEqual(['play outgoing', 'play disconnect']);
  });

  it('has only the last when it is refused', async () => {
    const { place } = await makeRig();
    const { media } = await place();
    media.emit('closed', { cause: 'hangup', error: voiceMLError(31002) });
    await tick();

    expect(heard).toEqual(['play disconnect']);
  });

  it('plays a default digit through an audio element without touching AudioContext when disabled', async () => {
    const { place, open } = await makeRig({ disableAudioContextSounds: true });
    const { call, media } = await place();
    await open(media);
    heard.length = 0;
    const elementCount = elements.length;

    call.sendDigits('1');
    await tick();

    expect(constructions).toBe(0);
    expect(resumptions).toBe(0);
    expect(tones).toEqual([]);
    expect(elements).toHaveLength(elementCount + 1);
    expect(elements.at(-1)!.url).toMatch(/^data:audio\/wav;base64,/);
    expect(heard).toEqual(['play digit']);
    expect(media.digits).toEqual(['1']);
  });

  it('still plays an application digit URL when AudioContext sounds are disabled', async () => {
    const { place, open } = await makeRig({ disableAudioContextSounds: true, sounds: { dtmf1: '/one.mp3' } });
    const { call, media } = await place();
    await open(media);
    heard.length = 0;

    call.sendDigits('1');
    await tick();

    expect(constructions).toBe(0);
    expect(resumptions).toBe(0);
    expect(tones).toEqual([]);
    expect(heard).toEqual(['play /one.mp3']);
    expect(media.digits).toEqual(['1']);
  });

  it('switches default digits between AudioContext and audio elements with updateOptions()', async () => {
    const { device, place, open } = await makeRig();
    const { call, media } = await place();
    await open(media);

    call.sendDigits('1');
    expect(tones).toEqual([[1230, 720]]);
    const constructed = constructions;

    contexts.forEach((context) => {
      context.state = 'suspended';
    });
    resumptions = 0;
    heard.length = 0;
    device.updateOptions({ disableAudioContextSounds: true });
    call.sendDigits('2');
    await tick();

    expect(constructions).toBe(constructed);
    expect(resumptions).toBe(0);
    expect(tones).toEqual([[1230, 720]]);
    expect(heard).toEqual(['play digit']);

    device.updateOptions({ disableAudioContextSounds: false });
    call.sendDigits('3');

    expect(resumptions).toBe(1);
    expect(tones).toEqual([[1230, 720], [1480, 720]]);
    expect(media.digits).toEqual(['1', '2', '3']);
  });

  it('is told apart by digits at the documented pace, with its pauses', async () => {
    const { place, open } = await makeRig({ sounds: { dtmf5: '/five.mp3' } });
    const { call, media } = await place();
    await open(media);
    heard.length = 0;
    call.sendDigits('1#w*5');
    expect(tones).toEqual([[1230, 720]]);
    await tick(200);
    expect(tones).toEqual([[1230, 720], [1480, 960]]);
    // The pause is 500 ms from the first digit.
    await tick(299);
    expect(tones).toHaveLength(2);
    await tick(1);
    expect(tones.at(-1)).toEqual([1230, 960]);
    await tick(200);
    expect(heard).toEqual(['play /five.mp3']);
    expect(media.digits).toEqual(['1#w*5']);
  });

  it('cancels delayed digits and their timers when the device is destroyed', async () => {
    const { device, place, open } = await makeRig({ sounds: { dtmf5: '/five.mp3' } });
    const { call, media } = await place();
    await open(media);
    call.sendDigits('1#w*5');
    const tonesAtDestroy = tones.length;

    device.destroy();
    heard.length = 0;

    expect(vi.getTimerCount()).toBe(0);
    await tick(2_000);
    expect(tones).toHaveLength(tonesAtDestroy);
    expect(heard).toEqual([]);
    expect(media.digits).toEqual(['1#w*5']);
  });

  it.each<[string, DeviceOptions, string, string]>([
    ['built-in', {}, 'outgoing', 'disconnect'],
    ['application', { sounds: { outgoing: '/outgoing.mp3', disconnect: '/disconnect.mp3' } }, '/outgoing.mp3', '/disconnect.mp3'],
  ])('stops in-flight %s outgoing and disconnect sounds when the device is destroyed', async (_, options, outgoing, disconnect) => {
    const { device, place, open } = await makeRig(options);
    const { media } = await place();
    await open(media);

    device.destroy();

    expect(heard).toEqual([`play ${outgoing}`, `play ${disconnect}`, `stop ${outgoing}`, `stop ${disconnect}`]);
    expect(elements.every(({ paused }) => paused)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, DeviceOptions, string]>([
    ['an application digit URL', { sounds: { dtmf1: '/one.mp3' } }, '/one.mp3'],
    ['the audio-element digit fallback', { disableAudioContextSounds: true }, 'digit'],
  ])('stops %s when the device is destroyed', async (_, options, name) => {
    const { device, place, open } = await makeRig(options);
    const { call, media } = await place();
    await open(media);
    heard.length = 0;
    call.sendDigits('1');
    await tick();
    const digit = elements.at(-1)!;
    expect(digit.paused).toBe(false);

    device.destroy();

    expect(digit.paused).toBe(true);
    expect(heard).toContain(`stop ${name}`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a pending play restart an element after the device is destroyed', async () => {
    const { device, place, open } = await makeRig({ sounds: { outgoing: '/outgoing.mp3' } });
    const { media } = await place();
    deferPlays = true;
    await open(media);
    expect(pendingPlays).toHaveLength(1);

    device.destroy();
    expect(pendingPlays).toHaveLength(2);
    pendingPlays.splice(0).forEach((resolve) => resolve());
    await tick();

    expect(elements.every(({ paused }) => paused)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops live digit oscillators without closing the shared AudioContext', async () => {
    const { device, place, open } = await makeRig();
    const { call, media } = await place();
    await open(media);
    call.sendDigits('1');
    const live = oscillators.slice(-2);
    expect(live).toHaveLength(2);
    const gain = gains.at(-1)!;
    const context = Device.audioContext;

    device.destroy();

    expect(live.every((oscillator) => oscillator.stopTimes.includes(0) && oscillator.disconnected)).toBe(true);
    expect(gain.disconnected).toBe(true);
    expect(Device.audioContext).toBe(context);

    const next = await makeRig();
    const placed = await next.place();
    await next.open(placed.media);
    placed.call.sendDigits('2');
    expect(tones.at(-1)).toEqual([1360, 720]);
  });

  it('releases digit nodes when they end and does not stop them again at destroy', async () => {
    const { device, place, open } = await makeRig();
    const { call, media } = await place();
    await open(media);
    call.sendDigits('1');
    const live = oscillators.slice(-2);
    const gain = gains.at(-1)!;

    live[0].end();

    expect(live.every(({ disconnected }) => disconnected)).toBe(true);
    expect(gain.disconnected).toBe(true);
    device.destroy();
    expect(live.map(({ stopTimes }) => stopTimes)).toEqual([[0.1], [0.1]]);
  });
});

describe('the sounds', () => {
  it('are turned off and on one by one', async () => {
    const { device, arrive, open } = await makeRig();
    const audio = device.audio!;
    expect([audio.incoming(), audio.outgoing(), audio.disconnect(), audio.digits()]).toEqual([true, true, true, true]);
    expect(audio.incoming(false)).toBe(false);
    expect(audio.incoming()).toBe(false);
    expect(audio.disconnect()).toBe(true);
    expect(audio.digits(false)).toBe(false);
    expect(audio.digits()).toBe(false);
    expect(audio.digits(true)).toBe(true);

    const { call, media } = await arrive();
    call.accept();
    await open(media);
    audio.disconnect(false);
    call.disconnect();
    await tick();
    expect(heard).toEqual([]);
  });

  it('digit tones are silenced by digits(false), while the digits still reach the wire', async () => {
    const { device, place, open } = await makeRig();
    const { call, media } = await place();
    await open(media);

    call.sendDigits('1');
    expect(tones).toEqual([[1230, 720]]);
    expect(media.digits).toEqual(['1']);

    device.audio!.digits(false);
    call.sendDigits('2');

    expect(tones).toEqual([[1230, 720]]);
    expect(media.digits).toEqual(['1', '2']);
  });

  it('silences digit tones of the application\'s own files as well', async () => {
    const { device, place, open } = await makeRig({ sounds: { dtmf1: '/one.mp3' } });
    const { call, media } = await place();
    await open(media);
    heard.length = 0;

    call.sendDigits('1');
    expect(heard).toEqual(['play /one.mp3']);

    device.audio!.digits(false);
    heard.length = 0;
    call.sendDigits('1');

    expect(heard).toEqual([]);
    expect(media.digits).toEqual(['1', '1']);
  });

  it('silences a run already sent, from its next delayed digit on', async () => {
    const { device, place, open } = await makeRig({ sounds: { dtmf1: '/one.mp3', dtmf2: '/two.mp3' } });
    const { call, media } = await place();
    await open(media);
    heard.length = 0;

    call.sendDigits('1w2');
    await tick(100);
    expect(heard).toEqual(['play /one.mp3']);

    device.audio!.digits(false);
    await tick(1_000);

    expect(heard).toEqual(['play /one.mp3', 'stop /one.mp3']);
    expect(media.digits).toEqual(['1w2']);
  });

  it('keeps its digit tones where there are no media devices: there is no audio to turn them off on', async () => {
    const transport = new FakeTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport, logLevel: 'silent' });
    devices.push(device);
    await device.register();
    await tick();
    expect(device.audio).toBeNull();

    const call = await device.connect({ params: { To: 'bob' } });
    call.sendDigits('1');

    expect(tones).toEqual([[1230, 720]]);
    expect(transport.calls.at(-1)!.digits).toEqual(['1']);
  });

  it('are the application\'s own where it gives them, and can be changed later', async () => {
    const { device, arrive } = await makeRig({ sounds: { incoming: '/ring.mp3' } });
    (await arrive()).call.reject();
    await tick();
    device.updateOptions({ sounds: { incoming: '/other.mp3' } });
    await arrive();

    expect(heard).toEqual(['play /ring.mp3 looped', 'stop /ring.mp3', 'play /other.mp3 looped']);
  });

  it('are primed with a muted play even when the application supplies them', async () => {
    await makeRig({ sounds: { dtmf1: '/beep.mp3' } });

    // A digit file the application supplies is not one of ours, but must be
    // primed like every sound, so a browser enforcing the gesture rule lets
    // it play later. (The built-in names incoming/outgoing/disconnect are
    // primed by their name; a supplied digit has no built-in to lean on.)
    expect(primed).toContain('prime /beep.mp3');
  });

  it('are played on the devices chosen for them, the ringtone on its own', async () => {
    const { device, arrive, open } = await makeRig();
    await device.audio!.ringtoneDevices.set(['desk', 'headset']);
    await device.audio!.speakerDevices.set('headset');
    const { call, media } = await arrive();
    const sinks = (name: string) => elements.filter((each) => nameOf(each) === name && !each.paused).map(({ sinkId }) => sinkId);
    expect(sinks('incoming')).toEqual(['desk', 'headset']);

    call.accept();
    await open(media);
    call.disconnect();
    await tick();
    expect(sinks('incoming')).toEqual([]);
    expect(sinks('disconnect')).toEqual(['headset']);
  });

  it('end after three seconds when a file goes on, but the ringtone does not', async () => {
    const { arrive, place, open } = await makeRig();
    const { call } = await arrive();
    await tick(60_000);
    expect(heard).toEqual(['play incoming looped']);
    call.reject();
    heard.length = 0;
    const { media } = await place();
    await open(media);
    await tick(3_000);
    expect(heard).toEqual(['play outgoing', 'stop outgoing']);
  });

  it('that the browser refuses change nothing but the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    refuse = new Error('play() failed because the user didn\'t interact with the document first');
    const { arrive, open } = await makeRig({ logLevel: 'warn' });
    const { call, media } = await arrive();
    call.accept();
    await open(media);

    expect(call.status()).toBe('open');
    expect(heard).toEqual([]);
    expect(warn.mock.calls.flat().join(' ')).toContain('A sound could not be played');
  });

  it('are left out where there is no audio', async () => {
    vi.stubGlobal('Audio', undefined);
    vi.stubGlobal('AudioContext', undefined);
    const { arrive, open } = await makeRig();
    const { call, media } = await arrive();
    call.accept();
    await open(media);
    call.sendDigits('1');

    expect(call.status()).toBe('open');
  });
});
