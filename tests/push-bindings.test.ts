// The contacts a registrar holds for a device that is woken by push. It keeps
// them for weeks and calls each, so there is to be one for each phone: after
// a restart, after the push token changed, and while the app is closed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { PushRegistration } from '../src/index.js';
import { PushContact } from '../src/push/push-contact.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const FIRST: PushRegistration = { provider: 'fcm', token: 'token-one' };
const SECOND: PushRegistration = { provider: 'fcm', token: 'token-two' };
const devices: Device[] = [];
const pageListeners = new Map<string, (event: { persisted: boolean }) => void>();

beforeEach(() => {
  vi.useFakeTimers();
  pageListeners.clear();
  vi.stubGlobal('window', {
    addEventListener: (name: string, listener: (event: { persisted: boolean }) => void) => pageListeners.set(name, listener),
    removeEventListener: () => undefined,
  });
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** An app that starts on a phone with this push registration. */
function start(registrar: FakeRegistrar, registration: PushRegistration | null | undefined, identity = 'alice') {
  let changed: ((registration: PushRegistration | null) => void) | undefined;
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, identity), {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      ...(registration === undefined
        ? {}
        : {
            push: {
              getRegistration: () => registration,
              onTokenChange: (listener: (registration: PushRegistration | null) => void) => {
                changed = listener;
              },
            },
          }),
    },
  });
  devices.push(device);
  return { device, rotate: (next: PushRegistration | null) => changed!(next) };
}

const bindings = (registrar: FakeRegistrar, identity = 'alice'): string[] => [
  ...(registrar.bindings.get(`${identity}@${DOMAIN}`) ?? []),
];

/** The one contact a phone has from its first start with this registration. */
async function contactOf(registration: PushRegistration): Promise<string> {
  const registrar = new FakeRegistrar(DOMAIN);
  await start(registrar, registration).device.register();
  const [contact] = bindings(registrar);
  return contact;
}

describe('the contact of a push device', () => {
  it('is the same after a restart, so that the registrar has one', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    await start(registrar, FIRST).device.register();
    const before = bindings(registrar);
    expect(before).toHaveLength(1);

    // The app was killed: nothing was unregistered.
    await start(registrar, FIRST).device.register();

    expect(bindings(registrar)).toEqual(before);
  });

  it('is another for another phone and for another client', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    await start(registrar, FIRST).device.register();
    await start(registrar, SECOND).device.register();
    await start(registrar, FIRST, 'bob').device.register();

    expect(bindings(registrar)).toHaveLength(2);
    const address = (contact: string): string => /sip:([^;]+)/.exec(contact)![1];
    const all = [...bindings(registrar), ...bindings(registrar, 'bob')].map(address);
    expect(new Set(all).size).toBe(3);
    expect(all[0]).toMatch(/^[a-z0-9]{11}@[a-z0-9]{11}\.invalid$/);
  });

  it('is made up at each start without push', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    await start(registrar, undefined).device.register();
    await start(registrar, null).device.register();

    expect(bindings(registrar)).toHaveLength(2);
    expect(bindings(registrar).join()).not.toContain('pn-');
  });
});

describe('a push token that changes', () => {
  it('replaces the contact, and the device stays registered throughout', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, rotate } = start(registrar, FIRST);
    await device.register();
    const unregistered = vi.fn();
    device.on('unregistered', unregistered);

    rotate(SECOND);
    await tick();

    expect(bindings(registrar)).toEqual([await contactOf(SECOND)]);
    expect(unregistered).not.toHaveBeenCalled();
  });

  it('replaces it when the connection is down at the time', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, rotate } = start(registrar, FIRST);
    await device.register();
    registrar.dropConnection();
    await tick();

    rotate(SECOND);
    await tick(1_000);

    expect(device.state).toBe('registered');
    expect(bindings(registrar)).toEqual([await contactOf(SECOND)]);
  });

  it('leaves a call in progress reachable, and settles once it is over', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, rotate } = start(registrar, FIRST);
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    await tick();
    expect(call.status()).toBe('open');
    const address = /sip:([^;]+)/.exec(bindings(registrar)[0])![1];

    rotate(SECOND);
    await tick();
    expect(bindings(registrar)).toHaveLength(1);
    expect(bindings(registrar)[0]).toContain(`sip:${address}`);
    expect(bindings(registrar)[0]).toContain('pn-prid=token-two');

    registrar.sendRemoteBye();
    await tick();
    expect(call.status()).toBe('closed');
    expect(registrar.received.some((message) => message.statusCode === 404)).toBe(false);
    expect(bindings(registrar)).toEqual([await contactOf(SECOND)]);
  });

  it('takes the push contact away when push is turned off', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, rotate } = start(registrar, FIRST);
    await device.register();

    rotate(null);
    await tick();

    expect(bindings(registrar)).toHaveLength(1);
    expect(bindings(registrar)[0]).not.toContain('pn-');
  });

  it('has an old contact that could not be removed tried again with the next registration', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, rotate } = start(registrar, FIRST);
    await device.register();
    const deliver = registrar.handleClientMessage.bind(registrar);
    const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
      if (!/^Contact: .*;expires=0$/m.test(raw.replaceAll('\r', ''))) {
        deliver(raw);
      }
    });
    rotate(SECOND);
    await tick(40_000);
    expect(bindings(registrar)).toHaveLength(2);

    spy.mockRestore();
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await tick();

    expect(bindings(registrar)).toEqual([await contactOf(SECOND)]);
  });
});

describe('a page that closes', () => {
  const close = (): void => pageListeners.get('pagehide')!({ persisted: false });

  it('leaves the contact a push wakes it through', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = start(registrar, FIRST);
    await device.register();

    close();
    await tick(2_000);

    expect(device.state).toBe('destroyed');
    expect(bindings(registrar)).toHaveLength(1);
    expect(registrar.activeTransport!.isConnected()).toBe(false);
  });

  it('takes away one that nothing can wake', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = start(registrar, undefined);
    await device.register();

    close();
    await tick(2_000);

    expect(bindings(registrar)).toEqual([]);
  });

  it('is not what destroy() is: that takes a push contact away too', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = start(registrar, FIRST);
    await device.register();

    device.destroy();
    await tick(2_000);

    expect(bindings(registrar)).toEqual([]);
  });
});

describe('PushContact', () => {
  const makeUri = () => {
    const params = new Map<string, string>();
    return {
      user: 'made-up' as string | undefined,
      host: 'random.invalid',
      setParam: (key: string, value?: string | null) => void params.set(key, value ?? ''),
      getParam: (key: string) => params.get(key),
      deleteParam: (key: string) => params.delete(key),
      toString() {
        return [`sip:${this.user}@${this.host}`, ...[...params].map((each) => each.join('='))].join(';');
      },
    };
  };

  it('does not ask for the removal of a contact that was unregistered, or that is back in use', () => {
    const uri = makeUri();
    const contact = new PushContact(uri, `alice@${DOMAIN}`);
    const register = (): string[] => {
      contact.offer();
      return contact.bind();
    };
    contact.update(FIRST, false);
    const first = uri.toString();
    expect(register()).toEqual([]);

    expect(contact.update(SECOND, false)).toBe(true);
    expect(register()).toEqual([first]);

    // Back to the first before its removal was confirmed: the second goes.
    const second = uri.toString();
    contact.update(FIRST, false);
    expect(register()).toEqual([second]);
    contact.release(second);
    contact.release();
    contact.update(null, false);
    expect(register()).toEqual([]);
    expect(contact.update(null, false)).toBe(false);
  });
});
