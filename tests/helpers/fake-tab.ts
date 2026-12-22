// What of a browser keeps a tab's Contact: session storage and Web Locks.

/** Session storage as a tab has it. A duplicated tab starts with a copy. */
export class FakeStorage {
  readonly items = new Map<string, string>();
  refuseWrites = false;
  refuseReads = false;

  getItem(key: string): string | null {
    if (this.refuseReads) {
      throw new Error('storage is not readable');
    }
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.refuseWrites) {
      throw new Error('storage is full');
    }
    this.items.set(key, value);
  }

  /** The storage of a tab duplicated from this one. */
  copy(): FakeStorage {
    const copy = new FakeStorage();
    for (const [key, value] of this.items) {
      copy.items.set(key, value);
    }
    return copy;
  }
}

/** The locks of one origin, shared by its tabs. */
export class FakeLocks {
  readonly held = new Set<string>();
  failure: 'rejects' | 'throws' | undefined;
  /** When set, a request is answered only once this has resolved. */
  gate: Promise<void> | undefined;

  request(name: string, _options: { ifAvailable: true }, held: (lock: unknown) => Promise<void> | undefined): Promise<unknown> {
    if (this.failure === 'throws') {
      throw new Error('locks are not allowed here');
    }
    if (this.failure === 'rejects') {
      return Promise.reject(new Error('locks are not allowed here'));
    }
    return (this.gate ?? Promise.resolve()).then(() => {
      if (this.held.has(name)) {
        held(null);
        return undefined;
      }

      this.held.add(name);
      return Promise.resolve(held({ name })).then(() => {
        this.held.delete(name);
      });
    });
  }
}
