// The address a browser tab registers under: its own for as long as it lives,
// so that a reload refreshes one binding, and never another tab's.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PushContact } from '../src/push/push-contact.js';
import { claimTabContact, tabRuntime, type ContactAddress } from '../src/sip/contact-identity.js';
import { FakeLocks, FakeStorage } from './helpers/fake-tab.js';

const AOR = 'alice@client.vml.voice.tel';
const KEY = `voiceml-rtc:contact:${AOR}`;
const FIRST: ContactAddress = { user: 'abcd1234', host: 'abcdefgh1234.invalid' };
const SECOND: ContactAddress = { user: 'wxyz9876', host: 'stuvwxyz9876.invalid' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the address of a tab', () => {
  it('is what the tab made the first time, and is kept for the next', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();

    const tab = await claimTabContact(AOR, FIRST, { storage, locks });

    expect(tab.address).toEqual(FIRST);
    expect(tab.kept).toBe(true);
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(FIRST);
    expect([...locks.held]).toEqual(['voiceml-rtc:contact:abcd1234@abcdefgh1234.invalid']);
  });

  it('is the same after a reload', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    (await claimTabContact(AOR, FIRST, { storage, locks })).release();
    await Promise.resolve();
    expect(locks.held.size).toBe(0);

    const reloaded = await claimTabContact(AOR, SECOND, { storage, locks });

    expect(reloaded.address).toEqual(FIRST);
    expect(reloaded.kept).toBe(true);
  });

  it('is another in a tab duplicated from one that is open, which keeps its own', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    const original = await claimTabContact(AOR, FIRST, { storage, locks });
    const copied = storage.copy();

    const duplicate = await claimTabContact(AOR, SECOND, { storage: copied, locks });

    expect(duplicate.address).toEqual(SECOND);
    expect(duplicate.kept).toBe(true);
    expect(JSON.parse(copied.items.get(KEY)!)).toEqual(SECOND);
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(FIRST);
    expect(locks.held.size).toBe(2);

    // Each reloads under its own.
    original.release();
    duplicate.release();
    await Promise.resolve();
    expect((await claimTabContact(AOR, FIRST, { storage, locks })).address).toEqual(FIRST);
    expect((await claimTabContact(AOR, FIRST, { storage: copied, locks })).address).toEqual(SECOND);
  });

  it('is kept apart for each address of record', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    await claimTabContact(AOR, FIRST, { storage, locks });

    const other = await claimTabContact('bob@client.vml.voice.tel', SECOND, { storage, locks });

    expect(other.address).toEqual(SECOND);
    expect(storage.items.size).toBe(2);
  });

  it.each([
    ['not JSON', '{'],
    ['another shape', '"abcd1234"'],
    ['a host that is an address', JSON.stringify({ user: 'abcd1234', host: 'example.com' })],
    ['a user with a separator', JSON.stringify({ user: 'ab;cd', host: 'abcdefgh1234.invalid' })],
    ['a missing host', JSON.stringify({ user: 'abcd1234' })],
  ])('is made anew when what was stored is %s', async (_what, stored) => {
    const storage = new FakeStorage();
    storage.items.set(KEY, stored);

    const tab = await claimTabContact(AOR, SECOND, { storage, locks: new FakeLocks() });

    expect(tab.address).toEqual(SECOND);
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(SECOND);
  });

  it('is made anew when the storage cannot be read', async () => {
    const storage = new FakeStorage();
    storage.items.set(KEY, JSON.stringify(FIRST));
    storage.refuseReads = true;

    const tab = await claimTabContact(AOR, SECOND, { storage, locks: new FakeLocks() });

    expect(tab.address).toEqual(SECOND);
    expect(tab.kept).toBe(true);
  });
});

describe('a browser that cannot keep an address', () => {
  it('has no session storage', async () => {
    const locks = new FakeLocks();

    const tab = await claimTabContact(AOR, FIRST, { storage: undefined, locks });

    expect(tab).toMatchObject({ address: FIRST, kept: false });
    expect(locks.held.size).toBe(0);
    expect(() => tab.release()).not.toThrow();
  });

  it('has no locks, so that two tabs could not be told apart', async () => {
    const storage = new FakeStorage();
    storage.items.set(KEY, JSON.stringify(FIRST));

    const tab = await claimTabContact(AOR, SECOND, { storage, locks: undefined });

    expect(tab).toMatchObject({ address: SECOND, kept: false });
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(FIRST);
  });

  it('cannot write its storage: the address is not held either', async () => {
    const storage = new FakeStorage();
    storage.refuseWrites = true;
    const locks = new FakeLocks();

    const tab = await claimTabContact(AOR, FIRST, { storage, locks });
    await Promise.resolve();

    expect(tab).toMatchObject({ address: FIRST, kept: false });
    expect(locks.held.size).toBe(0);
  });

  it('made an address that it could not read back', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();

    const tab = await claimTabContact(AOR, { user: '', host: 'abcdefgh1234.invalid' }, { storage, locks });
    const other = await claimTabContact(AOR, { user: 'abcd1234', host: '192.0.2.1' }, { storage, locks });

    expect(tab.kept).toBe(false);
    expect(other).toMatchObject({ address: { user: 'abcd1234', host: '192.0.2.1' }, kept: false });
    expect(storage.items.size).toBe(0);
    expect(locks.held.size).toBe(0);
  });

  it.each(['rejects', 'throws'] as const)('%s a lock', async (failure) => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    locks.failure = failure;

    const tab = await claimTabContact(AOR, FIRST, { storage, locks });

    expect(tab).toMatchObject({ address: FIRST, kept: false });
    expect(storage.items.size).toBe(0);
  });

  it('finds both the kept address and its own held: it registers under its own, unkept', async () => {
    const storage = new FakeStorage();
    storage.items.set(KEY, JSON.stringify(FIRST));
    const locks = new FakeLocks();
    locks.held.add('voiceml-rtc:contact:abcd1234@abcdefgh1234.invalid');
    locks.held.add('voiceml-rtc:contact:wxyz9876@stuvwxyz9876.invalid');

    const tab = await claimTabContact(AOR, SECOND, { storage, locks });

    expect(tab).toMatchObject({ address: SECOND, kept: false });
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(FIRST);
  });

  it('claims a fresh address for a restored tab when its kept address is held by a duplicate', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    const original = await claimTabContact(AOR, FIRST, { storage, locks });
    // The page is cached: its lock is released, while another tab (with a copy
    // of the storage) takes the kept address meanwhile.
    original.release();
    await Promise.resolve();
    const duplicate = await claimTabContact(AOR, SECOND, { storage: storage.copy(), locks });
    expect(duplicate.address).toEqual(FIRST);

    const restored = await claimTabContact(AOR, FIRST, { storage, locks });

    expect(restored.address).not.toEqual(FIRST);
    expect(restored.kept).toBe(true);
    expect(restored.address.user).toMatch(/^[a-z0-9]{1,64}$/i);
    expect(restored.address.host).toMatch(/^[a-z0-9-]{1,64}\.invalid$/i);
    expect(locks.held.has(`voiceml-rtc:contact:${restored.address.user}@${restored.address.host}`)).toBe(true);
    expect(JSON.parse(storage.items.get(KEY)!)).toEqual(restored.address);
    restored.release();
    duplicate.release();
    await Promise.resolve();
    expect(locks.held.size).toBe(0);
  });

  it('keeps the user agent\'s made-up address apart from the kept one for a later claim', () => {
    const uri = {
      user: FIRST.user as string | undefined,
      host: FIRST.host,
      setParam: () => undefined,
      getParam: () => undefined,
      deleteParam: () => undefined,
      toString: function () {
        return `sip:${this.user}@${this.host}`;
      },
    };
    const contact = new PushContact(uri, AOR);
    contact.rebase(SECOND, null, false);
    expect(contact.own).toEqual(FIRST);
    expect(uri.user).toBe(SECOND.user);
    expect(uri.host).toBe(SECOND.host);
  });
});

describe('the browser a tab runs in', () => {
  it('gives its session storage and its locks', () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('navigator', { locks });

    expect(tabRuntime()).toEqual({ storage, locks });
  });

  it('has neither outside a browser', () => {
    vi.stubGlobal('sessionStorage', undefined);
    vi.stubGlobal('navigator', undefined);

    expect(tabRuntime()).toEqual({ storage: undefined, locks: undefined });
  });

  it('has no storage where reading it is refused, as in a sandboxed frame', () => {
    const scope = globalThis as { sessionStorage?: unknown };
    const before = Object.getOwnPropertyDescriptor(scope, 'sessionStorage');
    Object.defineProperty(scope, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('The operation is insecure.');
      },
    });
    try {
      expect(tabRuntime().storage).toBeUndefined();
    } finally {
      if (before) {
        Object.defineProperty(scope, 'sessionStorage', before);
      } else {
        delete scope.sessionStorage;
      }
    }
  });

  it('is what a claim uses when it is given none', async () => {
    const storage = new FakeStorage();
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('navigator', { locks: new FakeLocks() });

    const tab = await claimTabContact(AOR, FIRST);

    expect(tab.kept).toBe(true);
    expect(storage.items.has(KEY)).toBe(true);
  });
});
