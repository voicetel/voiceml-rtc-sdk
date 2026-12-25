// The Contact of a device that can be woken by push, as the registrar holds it.
//
// The registrar keeps a push contact for weeks, so that a phone that is
// asleep can still be woken, and tells contacts apart by the whole address.
// sip.js makes the address up at each start. Left at that, every start of an
// app adds a binding and every change of the push token another, each of which
// is rung and pushed to for a call until it expires.
//
// So the address of a push contact follows from who the device is and from its
// push token, and is the same after a restart. One that is replaced is
// remembered until the registrar has let it go.

import { applyPushContactParams } from './contact-params.js';
import type { PushContactUri, PushRegistration } from './types.js';

/** The part of a sip.js URI this changes. */
export interface ContactUri extends PushContactUri {
  user: string | undefined;
  host: string;
  toString(): string;
}

// Eleven letters and digits that follow from a text: cyrb53, a 53-bit hash
// that is not for secrets. The token itself is in the same address.
function digest(text: string, seed: number): string {
  let high = 0xdeadbeef ^ seed;
  let low = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);

  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36).padStart(11, '0');
}

export class PushContact {
  /** The address sip.js made up for the user agent, which can be claimed again if a kept one is taken. */
  private readonly madeUp: { user: string | undefined; host: string };
  /** The device's own address, which serves while there is no push registration: what sip.js made up, or what the tab kept. */
  private made: { user: string | undefined; host: string };
  /** The contact as the last REGISTER had it, and as the registrar has it. */
  private offered: string | undefined;
  private bound: string | undefined;
  private readonly replaced = new Set<string>();

  /** Looks after the contact of a user agent, whose address of record is `address`. */
  constructor(
    private readonly uri: ContactUri,
    private readonly address: string,
  ) {
    this.madeUp = { user: uri.user, host: uri.host };
    this.made = { ...this.madeUp };
  }

  /**
   * Makes the contact that of a push registration, and reports whether that
   * changed it. The user and host stay as they are while a call is up: the far
   * side reaches the call through them, and would be answered 404.
   */
  update(registration: PushRegistration | null, inCall: boolean): boolean {
    const before = this.uri.toString();
    applyPushContactParams(this.uri, registration);
    if (!inCall) {
      const { user, host } = registration ? this.stable(registration) : this.made;
      this.uri.user = user;
      this.uri.host = host;
    }
    return this.uri.toString() !== before;
  }

  /** The address sip.js made up, kept apart from one the tab rebased onto. */
  get own(): { user: string | undefined; host: string } {
    return { ...this.madeUp };
  }

  /**
   * Gives the device another address of its own, and reports whether that
   * changed the contact. A push registration, or a call in progress, keeps
   * the contact as it is until it ends.
   */
  rebase(own: { user: string; host: string }, registration: PushRegistration | null, inCall: boolean): boolean {
    this.made = { ...own };
    return this.update(registration, inCall);
  }

  /** A REGISTER goes out with the contact as it is. */
  offer(): void {
    this.offered = this.uri.toString();
  }

  /** The registrar took it. Answers the contacts it has from before and is to let go. */
  bind(): string[] {
    if (this.bound !== undefined && this.bound !== this.offered) {
      this.replaced.add(this.bound);
    }
    this.bound = this.offered;
    if (this.bound !== undefined) {
      this.replaced.delete(this.bound);
    }
    return [...this.replaced];
  }

  /**
   * The registrar has none of the contact last offered any more. Answers the
   * others it has from before and is to let go.
   */
  unbind(): string[] {
    if (this.bound !== undefined && this.bound !== this.offered) {
      this.replaced.add(this.bound);
    }
    this.bound = undefined;
    return [...this.replaced];
  }

  /**
   * The registrar has let a replaced contact go. Reports whether it is the
   * one in use again, which happens when a push token comes back before the
   * answer does. Which of the two requests the registrar took last is not
   * known then, so the contact may have to be registered once more.
   */
  removed(contact: string): boolean {
    this.replaced.delete(contact);
    return contact === this.offered;
  }

  private stable({ provider, token, param = '' }: PushRegistration): { user: string; host: string } {
    const text = [this.address, provider, token, param].join('\n');
    return { user: digest(text, 1), host: `${digest(text, 2)}.invalid` };
  }
}
