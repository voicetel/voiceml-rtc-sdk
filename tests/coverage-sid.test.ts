// The identifiers the SDK mints, and the paths of their randomness that the
// browser path does not take.

import { describe, expect, it, vi } from 'vitest';
import { outboundConnectionId, voiceEventSid } from '../src/sid.js';

describe('voiceEventSid()', () => {
  it('is KX and 32 hex digits', () => {
    const sid = voiceEventSid();
    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
  });

  it('differs between calls', () => {
    expect(voiceEventSid()).not.toBe(voiceEventSid());
  });
});

describe('outboundConnectionId()', () => {
  it('is TJS and a dashed version-4 UUID', () => {
    const id = outboundConnectionId();
    expect(id).toMatch(/^TJS[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('differs between calls', () => {
    expect(outboundConnectionId()).not.toBe(outboundConnectionId());
  });
});

describe('the randomness fallback', () => {
  it('mints when crypto.getRandomValues is not there', () => {
    // The browser path uses crypto.getRandomValues; a runtime without it (an
    // old or stripped host) falls back to Math.random. Both must produce the
    // same shapes, and the fallback must fill every byte.
    const original = globalThis.crypto;
    try {
      // @ts-expect-error — removing the browser's crypto for this test only
      delete globalThis.crypto;
      expect(voiceEventSid()).toMatch(/^KX[0-9a-f]{32}$/);
      expect(outboundConnectionId()).toMatch(/^TJS[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });

  it('uses Math.random for every byte in the fallback', () => {
    const random = vi.fn(() => 0.5);
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const originalRandom = Math.random;
    try {
      Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
      Math.random = random;
      voiceEventSid();
      // 16 bytes for the sid; every one came from Math.random.
      expect(random).toHaveBeenCalledTimes(16);
    } finally {
      Math.random = originalRandom;
      if (originalDescriptor) Object.defineProperty(globalThis, 'crypto', originalDescriptor);
    }
  });
});
