// The Contact of a browser tab, kept for as long as the tab lives.
//
// sip.js makes a Contact up at each start, and the registrar tells bindings
// apart by it. A page that is reloaded therefore registers a second binding,
// and the first, whose connection is gone, is rung for every call until it
// expires. So a tab keeps its address: in its session storage, which a reload
// keeps and which another tab does not share.
//
// A tab that is duplicated, or opened from this one, starts with a copy of
// that storage. Two tabs under one address would take each other's calls, so
// an address is held with a lock for as long as it is in use, and a tab that
// finds it held makes its own. Where the browser has no session storage or
// no locks, the address is the one sip.js made up, as before.

/** The user and host of a Contact. */
export interface ContactAddress {
  user: string;
  host: string;
}

/** The lock of the Web Locks API, as far as it is used here. */
interface LockRequests {
  request(name: string, options: { ifAvailable: true }, held: (lock: unknown) => Promise<void> | undefined): Promise<unknown>;
}

/** What of the browser keeps an address: its session storage and its locks. */
export interface TabRuntime {
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  locks: LockRequests | undefined;
}

/** The address a tab registers under, held until it is released. */
export interface TabContact {
  readonly address: ContactAddress;
  /** Whether the address is kept for a reload, and held against other tabs. */
  readonly kept: boolean;
  release(): void;
}

const PREFIX = 'voiceml-rtc:contact:';
const USER = /^[a-z0-9]{1,64}$/i;
const HOST = /^[a-z0-9-]{1,64}\.invalid$/i;

/** The browser this runs in. Reading the storage of a sandboxed page throws. */
export function tabRuntime(): TabRuntime {
  const scope = globalThis as { sessionStorage?: Storage; navigator?: { locks?: LockRequests } };
  let storage: Storage | undefined;
  try {
    storage = scope.sessionStorage ?? undefined;
  } catch {
    storage = undefined;
  }

  return { storage, locks: scope.navigator?.locks ?? undefined };
}

function read(storage: NonNullable<TabRuntime['storage']>, key: string): ContactAddress | undefined {
  try {
    const kept = JSON.parse(storage.getItem(key) ?? 'null') as Partial<ContactAddress> | null;
    if (typeof kept?.user === 'string' && typeof kept.host === 'string' && USER.test(kept.user) && HOST.test(kept.host)) {
      return { user: kept.user, host: kept.host };
    }
  } catch {
    // Unreadable: the tab makes a new address.
  }

  return undefined;
}

function write(storage: NonNullable<TabRuntime['storage']>, key: string, address: ContactAddress): boolean {
  try {
    storage.setItem(key, JSON.stringify(address));
    return true;
  } catch {
    return false;
  }
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A fresh address for a restored tab whose kept and made-up addresses are both held. */
function freshAddress(): ContactAddress {
  const bytes = new Uint8Array(16);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const text = Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  return { user: text.slice(0, 8), host: `${text.slice(8)}.invalid` };
}

function sameAddress(one: ContactAddress, two: ContactAddress): boolean {
  return one.user === two.user && one.host === two.host;
}

/** Takes the lock of an address when no other tab has it. Answers how to let it go. */
function hold(locks: LockRequests, address: ContactAddress): Promise<(() => void) | undefined> {
  return new Promise((resolve) => {
    const refused = (): void => resolve(undefined);
    try {
      locks
        .request(`${PREFIX}${address.user}@${address.host}`, { ifAvailable: true }, (lock) => {
          if (!lock) {
            refused();
            return undefined;
          }

          return new Promise<void>((release) => {
            resolve(release);
          });
        })
        .catch(refused);
    } catch {
      refused();
    }
  });
}

function unkept(address: ContactAddress): TabContact {
  return { address, kept: false, release: () => undefined };
}

function keepable(address: ContactAddress): boolean {
  return USER.test(address.user) && HOST.test(address.host);
}

async function claimAddress(
  storage: NonNullable<TabRuntime['storage']>,
  locks: LockRequests,
  key: string,
  address: ContactAddress,
): Promise<{ tab?: TabContact; stop: boolean }> {
  const release = await hold(locks, address);
  if (!release) {
    return { stop: false };
  }
  // An address that cannot be stored is not kept, and so needs no lock.
  if (write(storage, key, address)) {
    return { tab: { address, kept: true, release }, stop: true };
  }
  release();
  return { stop: true };
}

async function claimFresh(
  storage: NonNullable<TabRuntime['storage']>,
  locks: LockRequests,
  key: string,
): Promise<TabContact | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await claimAddress(storage, locks, key, freshAddress());
    if (result.tab) {
      return result.tab;
    }
    if (result.stop) {
      return undefined;
    }
  }
  return undefined;
}

async function claimStored(
  storage: NonNullable<TabRuntime['storage']>,
  locks: LockRequests,
  key: string,
  made: ContactAddress,
): Promise<TabContact | undefined> {
  const before = read(storage, key);
  const candidates = before && !sameAddress(before, made) ? [before, made] : [made];
  for (const address of candidates) {
    const result = await claimAddress(storage, locks, key, address);
    if (result.tab) {
      return result.tab;
    }
    if (result.stop) {
      return undefined;
    }
  }
  if (!before || !sameAddress(before, made)) {
    return undefined;
  }
  // A restored tab can find its kept address, which was also its made-up
  // one, held by a duplicate. Take a fresh address rather than share it.
  return claimFresh(storage, locks, key);
}

/**
 * The Contact address of this tab for the address of record `aor`: the one
 * it registered under before a reload, or `made`, which is then kept for the
 * next one. Never rejects.
 */
export async function claimTabContact(aor: string, made: ContactAddress, runtime: TabRuntime = tabRuntime()): Promise<TabContact> {
  const { storage, locks } = runtime;
  // An address that could not be read back is not one to keep.
  if (!storage || !locks) {
    return unkept(made);
  }
  if (!keepable(made)) {
    return unkept(made);
  }
  const tab = await claimStored(storage, locks, `${PREFIX}${aor}`, made);
  return tab ?? unkept(made);
}
