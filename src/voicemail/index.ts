// Voicemail waiting: the first wiring version of `device.voicemail`. The
// feature task fills in message-summary subscriptions; until then every
// control reports unsupported with the reason and no event is emitted.

import { PublicEmitter } from '../emitter.js';
import type { SubscriptionManager } from '../subscriptions/index.js';
import type { SubscriptionCapability, SubscriptionResult, VoicemailState } from '../types.js';

const VOICEMAIL_UNSUPPORTED = 'Voicemail waiting subscriptions are not supported by this transport.';

/** The events `device.voicemail` raises. */
export interface VoicemailEvents {
  /** The waiting state changed. */
  change: (state: VoicemailState) => void;
}

export class Voicemail extends PublicEmitter<VoicemailEvents> {

  /** @internal Made by the Device. */
  constructor(protected readonly manager: SubscriptionManager) {
    super();
  }

  /** What this device and transport support for voicemail waiting. */
  capabilities(): SubscriptionCapability {
    return { status: 'unsupported', reason: VOICEMAIL_UNSUPPORTED };
  }

  /** Watches the device's own address for waiting messages. */
  async watch(): Promise<SubscriptionResult> {
    return { status: 'unsupported', reason: VOICEMAIL_UNSUPPORTED };
  }

  /** Stops watching for waiting messages. */
  async unwatch(): Promise<SubscriptionResult> {
    return { status: 'unsupported', reason: VOICEMAIL_UNSUPPORTED };
  }

  /** The last waiting state, or null before one arrived. */
  get state(): VoicemailState | null {
    return null;
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.removeAllListeners();
  }
}
