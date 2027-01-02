import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GATHERING_LIMIT_MS, waitForIceGathering } from '../../src/meeting/gathering.js';

const HOST = 'candidate:1 1 udp 2122260223 192.0.2.10 50000 typ host generation 0';
const REFLEXIVE = 'candidate:2 1 udp 1686052607 198.51.100.7 50000 typ srflx raddr 0.0.0.0 rport 0';
const RELAY = 'candidate:3 1 udp 41885439 203.0.113.9 60000 typ relay raddr 0.0.0.0 rport 0';

class GatheringConnection extends EventTarget {
  iceGatheringState: RTCIceGatheringState = 'gathering';
  localDescription: { sdp: string } | null = { sdp: 'v=0\r\n' };
  listening = 0;

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    this.listening += 1;
    super.addEventListener(...args);
  }

  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
    this.listening -= 1;
    super.removeEventListener(...args);
  }

  candidate(candidate: string | null): void {
    this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: candidate === null ? null : { candidate } }));
  }

  state(state: RTCIceGatheringState): void {
    this.iceGatheringState = state;
    this.dispatchEvent(new Event('icegatheringstatechange'));
  }
}

function start(pc: GatheringConnection) {
  const wait = waitForIceGathering(pc as unknown as RTCPeerConnection);
  const done = vi.fn();
  void wait.promise.then(done);
  return { wait, done };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('the wait for ICE gathering', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([['server-reflexive', REFLEXIVE], ['relayed', RELAY]])('ends at the first %s candidate', async (_kind, candidate) => {
    const pc = new GatheringConnection();
    const { done } = start(pc);
    pc.candidate(HOST);
    await settle();
    expect(done).not.toHaveBeenCalled();
    pc.candidate(candidate);
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(pc.listening).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends when gathering completes with local addresses only', async () => {
    const pc = new GatheringConnection();
    const { done } = start(pc);
    pc.candidate(HOST);
    pc.candidate(null);
    pc.state('gathering');
    await settle();
    expect(done).not.toHaveBeenCalled();
    pc.state('complete');
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('keeps the full limit for a connection without a reachable candidate', async () => {
    const pc = new GatheringConnection();
    const { done } = start(pc);
    pc.candidate(HOST);
    await vi.advanceTimersByTimeAsync(GATHERING_LIMIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(pc.listening).toBe(0);
  });

  it('ends at once when it is canceled', async () => {
    const pc = new GatheringConnection();
    const { wait, done } = start(pc);
    wait.cancel();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(pc.listening).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['gathering is complete', (pc: GatheringConnection) => { pc.iceGatheringState = 'complete'; }],
    ['the description has a reachable candidate', (pc: GatheringConnection) => { pc.localDescription = { sdp: `v=0\r\na=${REFLEXIVE}\r\n` }; }],
  ])('does not wait when %s', async (_when, prepare) => {
    const pc = new GatheringConnection();
    prepare(pc);
    const { wait, done } = start(pc);
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    wait.cancel();
  });

  it('waits for a candidate when the description is missing or has local addresses only', async () => {
    for (const description of [null, { sdp: `v=0\r\na=${HOST}\r\n` }]) {
      const pc = new GatheringConnection();
      pc.localDescription = description;
      const { done } = start(pc);
      await settle();
      expect(done).not.toHaveBeenCalled();
    }
  });

  it('does not wait on a connection without events', async () => {
    const { done } = start({ iceGatheringState: 'gathering' } as GatheringConnection);
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
  });
});
