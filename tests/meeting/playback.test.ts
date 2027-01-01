import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeetingPlayback } from '../../src/meeting/playback.js';
import { FakeMediaStream, FakeMediaTrack } from '../helpers/fake-meeting-media.js';

class FakeAudioElement {
  hidden = false;
  style: Record<string, string> = {};
  autoplay = false;
  attributes: Record<string, string> = {};
  srcObject: MediaStream | null = null;
  parentNode: FakeDocumentBody | null = null;
  playCalls = 0;
  pauseCalls = 0;
  removeCalls = 0;
  setSinkCalls: string[] = [];
  playResult: () => Promise<void> = () => Promise.resolve();
  sinkFailure: Error | undefined;
  setSinkId: ((deviceId: string) => Promise<void>) | undefined = async (deviceId: string) => {
    this.setSinkCalls.push(deviceId);
    if (this.sinkFailure !== undefined) throw this.sinkFailure;
  };

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    return this.playResult();
  }

  pause(): void {
    this.pauseCalls += 1;
  }

  remove(): void {
    this.removeCalls += 1;
    this.parentNode?.removeChild(this);
  }
}

class FakeDocumentBody {
  readonly children: FakeAudioElement[] = [];

  appendChild(element: FakeAudioElement): FakeAudioElement {
    this.children.push(element);
    element.parentNode = this;
    return element;
  }

  removeChild(element: FakeAudioElement): FakeAudioElement {
    const index = this.children.indexOf(element);
    if (index >= 0) this.children.splice(index, 1);
    element.parentNode = null;
    return element;
  }
}

class FakeDocument {
  readonly body = new FakeDocumentBody();
  readonly created: FakeAudioElement[] = [];
  readonly listeners = new Map<string, Set<EventListener>>();

  createElement(tag: string): unknown {
    if (tag !== 'audio') throw new Error(`unexpected element ${tag}`);
    const element = new FakeAudioElement();
    this.created.push(element);
    return element;
  }

  addEventListener(type: string, listener: EventListener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  gesture(type = 'click'): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(new Event('click'));
  }

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}

function track(id: string, kind: 'audio' | 'video'): FakeMediaTrack {
  return new FakeMediaTrack(kind, id);
}

function playbackTrack(id: string, kind: 'audio' | 'video' = 'audio') {
  const media = track(id, kind);
  const stream = new FakeMediaStream([media]);
  return {
    media,
    stream,
    input: { trackId: id, track: media as unknown as MediaStreamTrack, stream: stream as unknown as MediaStream },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('meeting playback', () => {
  it('plays audio tracks in hidden elements, ignores video, and cleans up on remove and destroy', () => {
    const document = new FakeDocument();
    vi.stubGlobal('document', document);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const playback = new MeetingPlayback();

    const first = playbackTrack('a1');
    const video = playbackTrack('v1', 'video');
    playback.add(first.input);
    playback.add(video.input);
    expect(document.created).toHaveLength(1);
    const element = document.created[0]!;
    expect(element.hidden).toBe(true);
    expect(element.style.display).toBe('none');
    expect(element.attributes['aria-hidden']).toBe('true');
    expect(element.srcObject).toBe(first.stream);
    expect(element.playCalls).toBe(1);
    expect(document.body.children).toEqual([element]);

    const replacement = playbackTrack('a1');
    playback.add(replacement.input);
    expect(element.pauseCalls).toBe(1);
    expect(element.parentNode).toBeNull();
    expect(document.created).toHaveLength(2);
    const second = document.created[1]!;
    expect(second.srcObject).toBe(replacement.stream);

    playback.remove('missing');
    playback.remove('a1');
    expect(second.pauseCalls).toBe(1);
    expect(second.srcObject).toBeNull();
    expect(second.parentNode).toBeNull();

    playback.add(playbackTrack('a2').input);
    playback.add(playbackTrack('a3').input);
    expect(document.body.children).toHaveLength(2);
    playback.destroy();
    expect(document.body.children).toEqual([]);
    expect(document.created.slice(-2).every((item) => item.parentNode === null)).toBe(true);
  });

  it('selects the output device on current and later elements and reports failures and unsupported browsers', async () => {
    const document = new FakeDocument();
    vi.stubGlobal('document', document);
    const playback = new MeetingPlayback();
    playback.add(playbackTrack('a1').input);
    const first = document.created[0]!;

    await expect(playback.setOutputDevice('  ')).resolves.toMatchObject({ status: 'failed' });
    await expect(playback.setOutputDevice('speaker-1')).resolves.toEqual({ status: 'ok' });
    expect(first.setSinkCalls).toEqual(['speaker-1']);

    playback.add(playbackTrack('a2').input);
    const second = document.created[1]!;
    expect(second.setSinkCalls).toEqual(['speaker-1']);

    const failure = new Error('sink refused');
    second.sinkFailure = failure;
    await expect(playback.setOutputDevice('speaker-2')).resolves.toMatchObject({
      status: 'failed', reason: 'The audio output device could not be selected.', originalError: failure,
    });
    // The first element moved, then rolled back to the previous device; the
    // refused device is not remembered for later tracks.
    expect(first.setSinkCalls).toEqual(['speaker-1', 'speaker-2', 'speaker-1']);
    playback.add(playbackTrack('a3').input);
    const third = document.created[2]!;
    expect(third.setSinkCalls).toEqual(['speaker-1']);

    second.sinkFailure = undefined;
    second.setSinkId = undefined;
    await expect(playback.setOutputDevice('speaker-3')).resolves.toMatchObject({ status: 'unsupported' });
    expect(first.setSinkCalls).toEqual(['speaker-1', 'speaker-2', 'speaker-1']);
    expect(third.setSinkCalls).toEqual(['speaker-1']);

    const emptyDocument = new FakeDocument();
    const originalEmptyCreate = emptyDocument.createElement.bind(emptyDocument);
    emptyDocument.createElement = (tag: string) => {
      const element = originalEmptyCreate(tag) as FakeAudioElement;
      element.setSinkId = undefined;
      return element;
    };
    vi.stubGlobal('document', emptyDocument);
    const empty = new MeetingPlayback();
    await expect(empty.setOutputDevice('speaker-1')).resolves.toMatchObject({ status: 'unsupported' });

    vi.stubGlobal('HTMLAudioElement', { prototype: { setSinkId: () => Promise.resolve() } });
    const supported = new MeetingPlayback();
    await expect(supported.setOutputDevice('speaker-1')).resolves.toEqual({ status: 'ok' });

    vi.stubGlobal('HTMLAudioElement', undefined);
    vi.stubGlobal('document', undefined);
    const noDocument = new MeetingPlayback();
    noDocument.add(playbackTrack('a1').input);
    await expect(noDocument.setOutputDevice('speaker-1')).resolves.toMatchObject({ status: 'unsupported' });
    noDocument.destroy();
  });

  it('goes back to the system default and on to a chosen device again', async () => {
    const document = new FakeDocument();
    vi.stubGlobal('document', document);
    const playback = new MeetingPlayback();
    playback.add(playbackTrack('a1').input);
    const first = document.created[0]!;
    await playback.setOutputDevice('speaker-1');
    await expect(playback.setOutputDevice('')).resolves.toEqual({ status: 'ok' });
    playback.add(playbackTrack('a2').input);
    const second = document.created[1]!;
    expect(first.setSinkCalls).toEqual(['speaker-1', '']);
    expect(second.setSinkCalls).toEqual([]);
    await expect(playback.setOutputDevice('speaker-2')).resolves.toEqual({ status: 'ok' });
    expect(second.setSinkCalls).toEqual(['speaker-2']);

    // Refused: everyone stays on the device that was chosen, also later ones.
    second.sinkFailure = new Error('sink refused');
    await expect(playback.setOutputDevice('')).resolves.toMatchObject({ status: 'failed' });
    expect(first.setSinkCalls).toEqual(['speaker-1', '', 'speaker-2', '', 'speaker-2']);
    playback.add(playbackTrack('a3').input);
    expect(document.created[2]!.setSinkCalls).toEqual(['speaker-2']);
  });

  describe('output device changes that overlap other work', () => {
    /** Every setSinkId call waits until the test settles it. */
    function held() {
      const document = new FakeDocument();
      const calls: Array<{ element: FakeAudioElement; id: string; settle(error?: Error): void }> = [];
      const sinks = new Map<FakeAudioElement, string>();
      const create = document.createElement.bind(document);
      document.createElement = (tag: string) => {
        const element = create(tag) as FakeAudioElement;
        sinks.set(element, '');
        element.setSinkId = (id: string) => new Promise<void>((resolve, reject) => {
          calls.push({
            element,
            id,
            settle: (error) => {
              if (error !== undefined) { reject(error); return; }
              sinks.set(element, id);
              resolve();
            },
          });
        });
        return element;
      };
      vi.stubGlobal('document', document);
      const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      /** Settles calls in order until none is left; `refuse` names a refused device. */
      const settleAll = async (refuse?: string) => {
        await flush();
        while (calls.length > 0) {
          const call = calls.shift()!;
          call.settle(call.id === refuse ? new Error('sink refused') : undefined);
          await flush();
        }
      };
      return { calls, flush, settleAll, sinks: () => [...sinks.values()] };
    }

    it('moves an element added while the change is pending', async () => {
      const env = held();
      const playback = new MeetingPlayback();
      playback.add(playbackTrack('a1').input);
      const change = playback.setOutputDevice('speaker-1');
      await env.flush();
      playback.add(playbackTrack('a2').input);
      await env.settleAll();
      await expect(change).resolves.toEqual({ status: 'ok' });
      expect(env.sinks()).toEqual(['speaker-1', 'speaker-1']);

      // The new element's own device is applied before the chosen one.
      const second = playback.setOutputDevice('speaker-2');
      await env.flush();
      playback.add(playbackTrack('a3').input);
      await env.settleAll();
      await expect(second).resolves.toEqual({ status: 'ok' });
      expect(env.sinks()).toEqual(['speaker-2', 'speaker-2', 'speaker-2']);
    });

    it('keeps every element on the previous device when the change is refused', async () => {
      const env = held();
      const playback = new MeetingPlayback();
      playback.add(playbackTrack('a1').input);
      const first = playback.setOutputDevice('speaker-1');
      await env.settleAll();
      await first;

      const refused = playback.setOutputDevice('speaker-2');
      await env.flush();
      playback.add(playbackTrack('a2').input);
      await env.settleAll('speaker-2');
      await expect(refused).resolves.toMatchObject({ status: 'failed' });
      expect(env.sinks()).toEqual(['speaker-1', 'speaker-1']);

      // Refused only by the element that was added meanwhile.
      const late = playback.setOutputDevice('speaker-3');
      await env.flush();
      playback.add(playbackTrack('a3').input);
      for (const call of env.calls.splice(0)) call.settle();
      await env.settleAll('speaker-3');
      await expect(late).resolves.toMatchObject({ status: 'failed' });
      expect(env.sinks()).toEqual(['speaker-1', 'speaker-1', 'speaker-1']);
    });

    it.each([undefined, 'speaker-1'])('applies overlapping changes in order (refused: %s)', async (refuse) => {
      const env = held();
      const playback = new MeetingPlayback();
      playback.add(playbackTrack('a1').input);
      playback.add(playbackTrack('a2').input);
      const first = playback.setOutputDevice('speaker-1');
      const second = playback.setOutputDevice('speaker-2');
      await env.settleAll(refuse);
      await expect(first).resolves.toMatchObject({ status: refuse === undefined ? 'ok' : 'failed' });
      await expect(second).resolves.toEqual({ status: 'ok' });
      playback.add(playbackTrack('a3').input);
      await env.settleAll();
      expect(env.sinks()).toEqual(['speaker-2', 'speaker-2', 'speaker-2']);
    });
  });

  it('retries autoplay-refused and throwing elements on the next user gesture', async () => {
    const document = new FakeDocument();
    vi.stubGlobal('document', document);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const playback = new MeetingPlayback();
    const originalCreate = document.createElement.bind(document);

    let attempts = 0;
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const created = originalCreate(tag) as FakeAudioElement;
      created.playResult = () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
        return Promise.resolve();
      };
      return created;
    });
    playback.add(playbackTrack('a1').input);
    createSpy.mockRestore();
    const blocked = document.created[0]!;
    expect(attempts).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(document.listenerCount()).toBe(4);

    document.gesture('click');
    expect(attempts).toBe(2);
    expect(blocked.playCalls).toBe(2);
    expect(document.listenerCount()).toBe(0);

    let syncAttempts = 0;
    const throwSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const created = originalCreate(tag) as FakeAudioElement;
      created.playResult = () => {
        syncAttempts += 1;
        if (syncAttempts === 1) throw new Error('play threw');
        return Promise.resolve();
      };
      return created;
    });
    playback.add(playbackTrack('a2').input);
    throwSpy.mockRestore();
    expect(document.listenerCount()).toBe(4);
    document.gesture('keydown');
    expect(syncAttempts).toBe(2);
    expect(document.listenerCount()).toBe(0);

    // Removing a pending track before a gesture detaches the listeners.
    const pendingSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const created = originalCreate(tag) as FakeAudioElement;
      created.playResult = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      return created;
    });
    playback.add(playbackTrack('a3').input);
    pendingSpy.mockRestore();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.listenerCount()).toBe(4);
    playback.remove('a3');
    expect(document.listenerCount()).toBe(0);

    playback.destroy();
    expect(document.listenerCount()).toBe(0);
  });
});
