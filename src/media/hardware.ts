// Hardware controls a browser can expose to a page: the system microphone
// activity indicator and, where Media Session accepts them, headset or
// system controls for muting and hanging up. Anything the browser does not
// provide is reported as unsupported and never faked.

import { hardwareCapabilities } from './capabilities.js';
import type { HardwareControlCapabilities, SupportState } from './capabilities.js';

/** The call controls a browser's hardware or system media surface may offer. */
export type HardwareControlAction = 'togglemicrophone' | 'hangup';

/** What the application wants done when a hardware control is pressed. */
export interface HardwareControlHandlers {
  /** Mute was requested or cleared; the argument is the requested muted state. */
  onToggleMute?: (muted: boolean) => void;
  /** The user asked to end the active call. */
  onHangUp?: () => void;
}

/** Which hardware controls were registered, and which this browser refused. */
export interface HardwareControlRegistration {
  status: SupportState;
  mediaSession: SupportState;
  actions: HardwareControlAction[];
  unsupported: HardwareControlAction[];
}

function mediaSessionOf(): MediaSession | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.mediaSession;
}

/**
 * The browser's hardware-control surface. `setMuted()` keeps the system's
 * microphone indicator in sync with the call's mute state when Media
 * Session supports it; `setHandlers()` registers the controls the browser
 * accepts and reports the rest as unsupported.
 */
export class HardwareControls {
  private handlers: HardwareControlHandlers = {};
  private readonly registered = new Set<HardwareControlAction>();
  private muted = false;
  private reportedMuted: boolean | undefined;

  /** The hardware capabilities of the current browser. */
  get capabilities(): HardwareControlCapabilities {
    return hardwareCapabilities();
  }

  /** Whether the last reported call state was muted. */
  get isMuted(): boolean {
    return this.muted;
  }

  /**
   * Registers handlers for the hardware controls the browser provides.
   * Controls the browser refuses are listed in `unsupported`, and no
   * synthetic key or UI event is raised in their place.
   */
  setHandlers(handlers: HardwareControlHandlers): HardwareControlRegistration {
    this.unregister();
    this.handlers = { ...handlers };
    const wanted: HardwareControlAction[] = [];
    if (this.handlers.onToggleMute) wanted.push('togglemicrophone');
    if (this.handlers.onHangUp) wanted.push('hangup');

    const capabilities = this.capabilities;
    if (capabilities.mediaSession === 'unsupported') {
      return { status: 'unsupported', mediaSession: 'unsupported', actions: [], unsupported: wanted };
    }

    const session = mediaSessionOf() as MediaSession;
    const actions: HardwareControlAction[] = [];
    const unsupported: HardwareControlAction[] = [];
    for (const action of wanted) {
      const listener =
        action === 'togglemicrophone'
          ? (): void => this.handlers.onToggleMute?.(!this.muted)
          : (): void => this.handlers.onHangUp?.();
      try {
        session.setActionHandler(action as MediaSessionAction, listener);
        this.registered.add(action);
        actions.push(action);
      } catch {
        unsupported.push(action);
      }
    }

    return {
      status: actions.length > 0 ? 'supported' : 'unsupported',
      mediaSession: 'supported',
      actions,
      unsupported,
    };
  }

  /**
   * Syncs the system microphone indicator with the active call's mute
   * state. A browser without `setMicrophoneActive` is left alone.
   */
  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.reportedMuted === muted) {
      return;
    }
    const session = mediaSessionOf();
    if (typeof session?.setMicrophoneActive !== 'function') {
      return;
    }
    this.reportedMuted = muted;
    try {
      void Promise.resolve(session.setMicrophoneActive(!muted)).catch(() => undefined);
    } catch {
      // Some browsers refuse the call outside a user gesture; the call's
      // own mute state is unaffected.
    }
  }

  /** Removes the handlers this object registered. */
  clear(): void {
    this.unregister();
    this.handlers = {};
  }

  private unregister(): void {
    const session = mediaSessionOf();
    for (const action of this.registered) {
      try {
        session?.setActionHandler(action as MediaSessionAction, null);
      } catch {
        // The media session went away with the page or browser.
      }
    }
    this.registered.clear();
  }
}
