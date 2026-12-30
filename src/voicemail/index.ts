// Voicemail waiting: whether messages wait for the device's own address, and
// how many, from the message-summary event package (RFC 3842).

import { PublicEmitter, detached } from '../emitter.js';
import type { SubscriptionManager } from '../subscriptions/index.js';
import type { SubscriptionCapability, SubscriptionResult, SubscriptionState, VoicemailState } from '../types.js';
import { parseMessageSummary } from './message-summary.js';
import type { MessageSummary } from './message-summary.js';

const EVENT = 'message-summary';
const UNSUPPORTED = 'Voicemail waiting subscriptions are not supported by this transport.';

/** The events `device.voicemail` raises. */
export interface VoicemailEvents {
  /** The waiting state, or the state of its subscription, changed. */
  change: (state: VoicemailState) => void;
}

function differs(one: VoicemailState | null, other: VoicemailState): boolean {
  return JSON.stringify({ ...one, updatedAt: 0 }) !== JSON.stringify({ ...other, updatedAt: 0 });
}

export class Voicemail extends PublicEmitter<VoicemailEvents> {
  private current: VoicemailState | null = null;
  private subscription: SubscriptionState = 'pending';
  /** The address watched, while one is, by the lasting name of its domain. */
  private watched: string | undefined;

  /** @internal Made by the Device. */
  constructor(private readonly manager: SubscriptionManager) {
    super();
  }

  /** What this device and transport support for voicemail waiting. */
  capabilities(): SubscriptionCapability {
    return this.manager.capabilities.subscriptions ? { status: 'supported' } : { status: 'unsupported', reason: UNSUPPORTED };
  }

  /** Watches the device's own address for waiting messages. Watched already, nothing changes. */
  async watch(): Promise<SubscriptionResult> {
    const capability = this.capabilities();
    if (capability.status === 'unsupported') {
      return capability;
    }
    const address = this.manager.lastingAddress();
    if (address === undefined) {
      return { status: 'failed', reason: 'The device has no address yet, so its messages cannot be watched.' };
    }
    const before = this.watched;
    this.watched = address;
    const result = await this.manager.watch([address], {
      event: EVENT,
      accept: ['application/simple-message-summary'],
      onNotify: ({ body }) => this.show(parseMessageSummary(body)),
      onState: (state) => this.heard(state),
    });
    if (result.status !== 'ok' && this.watched === address) {
      this.watched = before;
    }
    return result;
  }

  /** Stops watching for waiting messages. `state` is null again. */
  async unwatch(): Promise<SubscriptionResult> {
    const capability = this.capabilities();
    if (capability.status === 'unsupported') {
      return capability;
    }
    this.forget();
    return this.manager.unwatch(EVENT);
  }

  /**
   * The last waiting state, or null before one arrived. It is kept while the
   * subscription is made again, which its `subscription` tells.
   */
  get state(): VoicemailState | null {
    return this.current;
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.forget();
    this.removeAllListeners();
  }

  private forget(): void {
    this.watched = undefined;
    this.current = null;
    this.subscription = 'pending';
  }

  private heard(state: SubscriptionState): void {
    this.subscription = state;
    if (state === 'terminated' || state === 'refused') {
      // A device that takes another address has it only just after this is said.
      queueMicrotask(() => {
        this.follow();
        this.tellRefusal();
      });
    }
    if (this.current) {
      this.show(this.current);
    }
  }

  /** Once the device is somebody else: the messages known are not theirs, and their own address is watched. */
  private follow(): void {
    if (this.watched === undefined || this.watched === this.manager.lastingAddress()) {
      return;
    }
    const shown = this.current !== null;
    this.forget();
    void this.manager.unwatch(EVENT);
    if (shown) {
      // Puts the lamp out. Nothing is known of the new address yet, so `state` stays null.
      const state: VoicemailState = Object.freeze({ waiting: false, subscription: 'pending', updatedAt: Date.now() });
      detached(() => this.emit('change', state));
    }
    void this.watch();
  }

  /** Refused before anything was known: there is no state to show it on, so it is told alone. */
  private tellRefusal(): void {
    if (this.watched !== undefined && this.current === null && this.subscription === 'refused') {
      const state: VoicemailState = Object.freeze({ waiting: false, subscription: 'refused', updatedAt: Date.now() });
      detached(() => this.emit('change', state));
    }
  }

  private show(summary: MessageSummary): void {
    const state: VoicemailState = Object.freeze({ ...summary, subscription: this.subscription, updatedAt: Date.now() });
    if (differs(this.current, state)) {
      this.current = state;
      detached(() => this.emit('change', state));
    }
  }
}
