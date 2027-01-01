// Push wake-up coordinator for mobile applications (Capacitor, PushKit, FCM).
//
// Bridges a platform-agnostic PushAdapter into SIP registration lifecycle:
// 1. Tracks the device's current PushRegistration (RFC 8599 pn-* params) and
//    notifies the transport whenever the token changes or is revoked.
// 2. Normalizes incoming FCM / APNs wake and call-ended payloads.
// 3. Deduplicates concurrent wake pushes for the same SIP Call-ID and
//    redeliveries after the INVITE arrived, triggers re-registration to
//    receive the parked INVITE, expires stale wakes if no INVITE arrives
//    before `wakeTimeoutMs` (an anonymous wake is consumed by the INVITE that
//    matches no identified wake), and flags calls declined or ended before the
//    INVITE lands so the transport rejects them immediately.

import { Emitter } from '../emitter.js';
import {
  applyPushContactParams,
  normalizePushRegistration,
  pushRegistrationsEqual,
} from './contact-params.js';
import type {
  PushAdapter,
  PushCallEndedNotification,
  PushContactUri,
  PushIncomingCallNotification,
  PushNotification,
  PushRegistration,
  PushUnsubscribe,
} from './types.js';

export const DEFAULT_PUSH_WAKE_TIMEOUT_MS = 45_000;
const ENDED_CALL_RETENTION_MS = 120_000;
/** How long the first push-registration read may take before the device goes on without push. */
const GET_REGISTRATION_TIMEOUT_MS = 10_000;

export interface PushWakeEvents {
  /** Emitted when the device push registration changes (new token, rotation, or cleared). */
  registrationChange: (registration: PushRegistration | null) => void;
  /** Emitted when an incoming-call wake push arrives (deduplicated per Call-ID). */
  incomingPush: (notification: PushIncomingCallNotification) => void;
  /** Emitted when a call-ended push arrives for a pushed call, unless it was answered here. */
  callEndedPush: (notification: PushCallEndedNotification) => void;
  /** Emitted when a woken call's SIP INVITE never arrives before `wakeTimeoutMs`. */
  wakeTimeout: (notification: PushIncomingCallNotification) => void;
}

export interface PushWakeControllerOptions {
  /** Platform push adapter (no Capacitor dependency). */
  adapter: PushAdapter;
  /** Called when an incoming-call push should wake and re-register the SIP transport. */
  onWake: (notification: PushIncomingCallNotification) => void | Promise<void>;
  /** Called when an actual INVITE consumes an anonymous wake. */
  onAnonymousWakeConsumed?: ((notification: PushIncomingCallNotification) => void) | undefined;
  /** Called when the push registration changes after startup (token rotation or opt-out). */
  onRegistrationChange?: ((registration: PushRegistration | null) => void | Promise<void>) | undefined;
  /** Called when an adapter or callback raises an error. */
  onError?: ((error: unknown) => void) | undefined;
  /** How long to wait for the parked SIP INVITE after a wake push. Defaults to 45000 ms. */
  wakeTimeoutMs?: number | undefined;
}

function readStringField(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

/**
 * Parses a raw FCM data map, APNs PushKit payload, or pre-normalized object
 * into a `PushNotification`. Returns `null` for non-call notifications (such as
 * `offline_message`) or malformed payloads.
 */
export function parsePushNotification(raw: unknown): PushNotification | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const rawType = readStringField(record, 'type')?.toLowerCase();

  if (rawType === 'call_ended') {
    return parseCallEnded(record);
  }

  if (rawType !== undefined && rawType !== 'incoming_call') {
    return null;
  }

  return parseIncomingCall(record);
}

function parseCallEnded(record: Record<string, unknown>): PushNotification | null {
  const callId = readStringField(record, 'callId', 'call_id');
  if (!callId) {
    return null;
  }

  const reason = readStringField(record, 'reason');
  const callerNumber = readStringField(record, 'callerNumber', 'caller_id');

  return {
    type: 'call_ended',
    callId,
    ...(reason !== undefined ? { reason } : {}),
    ...(callerNumber !== undefined ? { callerNumber } : {}),
  };
}

/** The bridge token in a Client Call Notification, without exposing it in the normalized event. */
export function bridgeTokenFromPayload(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return validBridgeToken((raw as Record<string, unknown>).twi_bridge_token);
}

function validBridgeToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const token = raw.trim();
  // The platform currently mints compact direct-encryption JWEs. Bound the
  // bearer value and forbid all whitespace/control characters before it can
 // reach a SIP header. The direct encrypted-key segment is empty.
  if (token.length === 0 || token.length > 4096 || !/^[\w-]+\.[\w-]*\.[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    return undefined;
  }
  return token;
}

function parseIncomingCall(record: Record<string, unknown>): PushNotification | null {
  const callId = readStringField(record, 'callId', 'call_id');
  const callerNumber = readStringField(record, 'callerNumber', 'caller_id', 'twi_from');
  const callerName = readStringField(record, 'callerName', 'caller_name');
  const verStat = readStringField(record, 'verStat', 'verstat');
  const bridgeToken = validBridgeToken(record.twi_bridge_token);

  // Both typed FCM payloads and type-less APNs VoIP payloads must identify a
  // call. Verification metadata alone is not enough. A bridge token identifies
  // a waiting call without confusing its CA CallSid with the SIP Call-ID.
  if (!callId && !callerNumber && !callerName && !bridgeToken) {
    return null;
  }

  return {
    type: 'incoming_call',
    ...(callId !== undefined ? { callId } : {}),
    ...(callerNumber !== undefined ? { callerNumber } : {}),
    ...(callerName !== undefined ? { callerName } : {}),
    ...(verStat !== undefined ? { verStat } : {}),
  };
}

interface PendingWakeEntry {
  notification: PushIncomingCallNotification;
  timer: ReturnType<typeof setTimeout>;
}

interface ConsumedAnonymousWake {
  notification: PushIncomingCallNotification;
  timer: ReturnType<typeof setTimeout>;
}

/** Whether two type-less wakes can be the same push: any field both name must match. */
function sameAnonymousWake(one: PushIncomingCallNotification, two: PushIncomingCallNotification): boolean {
  for (const field of ['callerNumber', 'callerName', 'verStat'] as const) {
    if (one[field] !== undefined && two[field] !== undefined && one[field] !== two[field]) {
      return false;
    }
  }
  return true;
}

export class PushWakeController extends Emitter<PushWakeEvents> {
  private readonly adapter: PushAdapter;
  private readonly onWake: (notification: PushIncomingCallNotification) => void | Promise<void>;
  private readonly onAnonymousWakeConsumed: ((notification: PushIncomingCallNotification) => void) | undefined;
  private readonly onRegistrationChange:
    | ((registration: PushRegistration | null) => void | Promise<void>)
    | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly wakeTimeoutMs: number;

  private registration: PushRegistration | null = null;
  private registrationUpdateReceived = false;
  private started = false;
  private destroyed = false;
  private startPromise: Promise<PushRegistration | null> | undefined;
  private registrationDeadline: { timer: ReturnType<typeof setTimeout>; finish: () => void } | undefined;
  private signalDestroyed!: () => void;
  private readonly destroyedSignal = new Promise<void>((resolve) => {
    this.signalDestroyed = () => resolve();
  });
  private unsubscribers: PushUnsubscribe[] = [];
  private readonly pendingByCallId = new Map<string, PendingWakeEntry>();
  private readonly anonymousWakes = new Set<PendingWakeEntry>();
  private readonly expiredAnonymousWakes = new Set<PendingWakeEntry>();
  private readonly consumedAnonymousWakes = new Set<ConsumedAnonymousWake>();
  private readonly endedCallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly answeredCallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deliveredCallTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: PushWakeControllerOptions) {
    super();
    this.adapter = options.adapter;
    this.onWake = options.onWake;
    this.onAnonymousWakeConsumed = options.onAnonymousWakeConsumed;
    this.onRegistrationChange = options.onRegistrationChange;
    this.onError = options.onError;
    this.wakeTimeoutMs =
      typeof options.wakeTimeoutMs === 'number' && options.wakeTimeoutMs > 0
        ? options.wakeTimeoutMs
        : DEFAULT_PUSH_WAKE_TIMEOUT_MS;
  }

  /** Current normalized push registration, or null when push is disabled/unavailable. */
  get currentRegistration(): PushRegistration | null {
    return this.registration;
  }

  /** Snapshot of incoming-call wakes still awaiting a SIP INVITE. */
  get pendingWakes(): readonly PushIncomingCallNotification[] {
    const out: PushIncomingCallNotification[] = [];
    for (const entry of this.pendingByCallId.values()) {
      out.push(entry.notification);
    }
    for (const entry of this.anonymousWakes) {
      out.push(entry.notification);
    }
    return out;
  }

  /**
   * Subscribes to the push adapter and resolves the initial registration.
   * Safe to call multiple times: subsequent calls join the initial startup.
   */
  start(): Promise<PushRegistration | null> {
    if (this.destroyed) {
      return Promise.resolve(null);
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.started = true;
    let initialRegistration: Promise<PushRegistration | null>;
    try {
      // Keep subscriptions synchronous so callers can forward adapter events
      // immediately after start(), but turn host throws into promise rejections.
      this.subscribeAdapter();
      initialRegistration = this.withRegistrationDeadline(
        Promise.resolve().then(() => this.adapter.getRegistration()),
      );
    } catch (error) {
      initialRegistration = Promise.reject(error);
    }

    this.startPromise = initialRegistration
      .then((raw) => {
        if (this.destroyed) {
          return null;
        }
        // Any valid live update, including an explicit null opt-out, is newer
        // than the initial read and must not be overwritten by its stale result.
        if (!this.registrationUpdateReceived && raw !== null && raw !== undefined) {
          this.registration = normalizePushRegistration(raw);
        }
        return this.registration;
      })
      .catch((error: unknown) => {
        this.reportError(error);
        return this.registration;
      });

    return this.startPromise;
  }

  // A registration read that never settles would hang every register() and
  // connect() behind it: after the deadline the device goes on without push,
  // and the timer is let go when the read settles first. A read that settles
  // later, as behind a permission prompt, is given to takeLateRegistration().
  private withRegistrationDeadline(read: Promise<PushRegistration | null>): Promise<PushRegistration | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish!: () => void;
    const deadline = new Promise<PushRegistration | null>((resolve) => {
      finish = () => resolve(null);
      timer = setTimeout(() => {
        this.registrationDeadline = undefined;
        resolve(null);
        void this.takeLateRegistration(read);
      }, GET_REGISTRATION_TIMEOUT_MS);
      this.registrationDeadline = { timer, finish };
    });

    return Promise.race([read, deadline]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (this.registrationDeadline?.timer === timer) {
        this.registrationDeadline = undefined;
      }
    });
  }

  /**
   * Applies the current push registration's RFC 8599 params onto a SIP Contact URI.
   */
  applyToContact(uri: PushContactUri): boolean {
    return applyPushContactParams(uri, this.registration);
  }

  /**
   * Processes a push notification payload (called automatically when the
   * adapter implements `onNotification`, or manually by applications that
   * forward push events directly).
   */
  handleNotification(raw: unknown): PushNotification | null {
    return this.handleNotificationDetailed(raw)?.notification ?? null;
  }

  /** Includes the accepted wake, which follows metadata merging, for claim ownership. */
  handleNotificationDetailed(raw: unknown): { notification: PushNotification; wake?: PushIncomingCallNotification } | null {
    if (this.destroyed) return null;
    const parsed = parsePushNotification(raw);
    if (!parsed) return null;

    if (parsed.type === 'call_ended') {
      this.handleCallEnded(parsed);
      return { notification: parsed };
    }
    const wake = this.handleIncomingPush(parsed, bridgeTokenFromPayload(raw) !== undefined);
    return { notification: parsed, ...(wake ? { wake } : {}) };
  }

  /**
   * Records that the user declined an incoming call from push UI before the
   * parked SIP INVITE arrived. When that INVITE arrives, `noteInviteArrived`
   * returns `'reject'`.
   */
  declinePendingCall(callId: string): void {
    if (this.destroyed || !callId) {
      return;
    }
    this.clearPendingByCallId(callId);
    this.markCallEnded(callId);
  }

  /**
   * Called when an incoming SIP INVITE arrives with `callId`. Clears any
   * pending wake timeout for that Call-ID and reports whether the call should
   * be accepted normally (`'accept'`) or rejected immediately (`'reject'`)
   * because a `call_ended` push, pre-INVITE decline, or wake timeout already
   * closed it. Anonymous late INVITEs are rejected while any anonymous timeout
   * tombstone remains, since they cannot be correlated with a specific wake.
   *
   * An INVITE always carries a SIP Call-ID, while a type-less APNs VoIP wake
   * may carry none: an INVITE that matches no identified pending wake is the
   * parked call of the oldest anonymous wake, and consumes it, so that wake's
   * timeout cannot fire on a call that is ringing.
   */
  noteInviteArrived(callId: string | undefined): 'accept' | 'reject' {
    if (this.destroyed) {
      return 'reject';
    }

    if (callId) {
      const hadPending = this.pendingByCallId.has(callId);
      this.clearPendingByCallId(callId);
      if (this.endedCallTimers.has(callId)) {
        return 'reject';
      }
      this.remember(this.deliveredCallTimers, callId);
      if (!hadPending) {
        this.consumeOldestAnonymousWake();
      }
    } else {
      // Without a Call-ID, a late INVITE for an expired wake cannot be told
      // apart from one for a newer wake. Fail closed until the tombstones age
      // out rather than recreating UI that wakeTimeout already tore down.
      if (this.expiredAnonymousWakes.size > 0) {
        return 'reject';
      }

      // Match the anonymous wakes that carried no Call-ID.
      this.consumeOldestAnonymousWake();
    }

    return 'accept';
  }

  /**
   * Records that a call was answered here. The platform tells every device it
   * woke that the call was answered, this one included, where it goes on.
   */
  noteAnswered(callId: string): void {
    if (!this.destroyed) {
      this.remember(this.answeredCallTimers, callId);
    }
  }

  /**
   * Detaches adapter subscriptions and clears all pending timers.
   */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.signalDestroyed();
    const deadline = this.registrationDeadline;
    this.registrationDeadline = undefined;
    if (deadline) {
      clearTimeout(deadline.timer);
      deadline.finish();
    }

    for (const unsubscribe of this.unsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Ignore cleanup errors from host adapters.
      }
    }
    this.unsubscribers = [];

    for (const entry of this.pendingByCallId.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingByCallId.clear();

    for (const entry of this.anonymousWakes) {
      clearTimeout(entry.timer);
    }
    this.anonymousWakes.clear();

    for (const entry of this.expiredAnonymousWakes) {
      clearTimeout(entry.timer);
    }
    this.expiredAnonymousWakes.clear();

    for (const entry of this.consumedAnonymousWakes) {
      clearTimeout(entry.timer);
    }
    this.consumedAnonymousWakes.clear();

    for (const timers of [this.endedCallTimers, this.answeredCallTimers, this.deliveredCallTimers]) {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    }

    this.removeAllListeners();
  }

  private subscribeAdapter(): void {
    if (typeof this.adapter.onTokenChange === 'function') {
      const unsub = this.adapter.onTokenChange((next) => {
        this.handleTokenChange(next);
      });
      if (typeof unsub === 'function') {
        this.unsubscribers.push(unsub);
      }
    }

    if (typeof this.adapter.onNotification === 'function') {
      const unsub = this.adapter.onNotification((payload) => {
        this.handleNotification(payload);
      });
      if (typeof unsub === 'function') {
        this.unsubscribers.push(unsub);
      }
    }
  }

  // The device went on without push. What the adapter answers after all is a
  // change of the registration, unless it has announced a newer one.
  private async takeLateRegistration(read: Promise<PushRegistration | null>): Promise<void> {
    try {
      const registration = await Promise.race([read, this.destroyedSignal]);
      if (this.destroyed) {
        return;
      }
      if (registration && !this.registrationUpdateReceived) {
        this.handleTokenChange(registration);
      }
    } catch (error) {
      if (!this.destroyed) {
        this.reportError(error);
      }
    }
  }

  private handleTokenChange(raw: PushRegistration | null): void {
    if (this.destroyed) {
      return;
    }

    let normalized: PushRegistration | null;
    try {
      normalized = normalizePushRegistration(raw);
    } catch (error) {
      this.reportError(error);
      return;
    }

    // Record even an equal value: null is otherwise indistinguishable from no
    // live update when the initial getRegistration() read completes later.
    this.registrationUpdateReceived = true;

    if (pushRegistrationsEqual(this.registration, normalized)) {
      return;
    }

    this.registration = normalized;
    this.emit('registrationChange', normalized);

    if (this.started && this.onRegistrationChange) {
      void Promise.resolve()
        .then(() => this.onRegistrationChange!(normalized))
        .catch((error: unknown) => this.reportError(error));
    }
  }

  private handleIncomingPush(notification: PushIncomingCallNotification, bridgeToken = false): PushIncomingCallNotification | undefined {
    const callId = notification.callId;
    if (callId) {
      if (this.endedCallTimers.has(callId)) {
        return undefined;
      }
      if (this.deliveredCallTimers.has(callId) || this.answeredCallTimers.has(callId)) {
        // The INVITE for this Call-ID was already delivered, or the call was
        // answered here: a redelivery of a consumed wake. Re-arming it would
        // repeat incomingPush and end in a wakeTimeout nothing can cancel,
        // for a call that is live or already gone.
        return undefined;
      }
      const existing = this.pendingByCallId.get(callId);
      if (existing) {
        // Duplicate wake push for the same parked call: update metadata in
        // place without triggering a duplicate wake cycle. Return the merged
        // object so a newly introduced claim follows its eventual timeout.
        existing.notification = { ...existing.notification, ...notification };
        return existing.notification;
      }

      const timer = setTimeout(() => {
        const entry = this.pendingByCallId.get(callId);
        if (!entry || this.destroyed) {
          return;
        }
        this.pendingByCallId.delete(callId);
        this.markCallEnded(callId);
        this.emit('wakeTimeout', entry.notification);
      }, this.wakeTimeoutMs);

      this.pendingByCallId.set(callId, { notification, timer });
    } else {
      const duplicate = this.anonymousDuplicate(notification, bridgeToken);
      if (duplicate !== undefined) {
        return duplicate ?? undefined;
      }
      const entry: PendingWakeEntry = {
        notification,
        timer: setTimeout(() => {
          if (!this.anonymousWakes.has(entry) || this.destroyed) {
            return;
          }
          this.anonymousWakes.delete(entry);
          entry.timer = setTimeout(() => {
            this.expiredAnonymousWakes.delete(entry);
          }, ENDED_CALL_RETENTION_MS);
          this.expiredAnonymousWakes.add(entry);
          this.emit('wakeTimeout', entry.notification);
        }, this.wakeTimeoutMs),
      };
      this.anonymousWakes.add(entry);
    }

    this.emit('incomingPush', notification);
    // Application listeners are synchronous. A decline, call_ended, destroy or
    // actual INVITE during that event owns the wake now; do not resurrect it.
    if (!this.isPendingNotification(notification)) return undefined;
    void Promise.resolve()
      .then(() => this.onWake(notification))
      .catch((error: unknown) => this.reportError(error));
    return notification;
  }

  /**
   * Returns null for a late copy of a consumed wake, the merged notification
   * for a duplicate still pending, and undefined for a new anonymous wake. A
   * bridge token identifies a distinct waiting call, so it never matches an
   * earlier anonymous wake, consumed or pending, from the same caller. Same-
   * token redelivery is filtered by the transport's bridge claim queue first.
   */
  private anonymousDuplicate(
    notification: PushIncomingCallNotification,
    bridgeToken: boolean,
  ): PushIncomingCallNotification | null | undefined {
    if (bridgeToken) {
      return undefined;
    }
    for (const consumed of this.consumedAnonymousWakes) {
      if (sameAnonymousWake(consumed.notification, notification)) {
        return null;
      }
    }
    for (const entry of this.anonymousWakes) {
      if (sameAnonymousWake(entry.notification, notification)) {
        entry.notification = { ...entry.notification, ...notification };
        return entry.notification;
      }
    }
    return undefined;
  }

  private isPendingNotification(notification: PushIncomingCallNotification): boolean {
    if (notification.callId) {
      // The entry is stable while metadata merges replace its notification.
      // Decline/end/INVITE/destroy remove the entry itself.
      return this.pendingByCallId.has(notification.callId);
    }
    for (const entry of this.anonymousWakes) {
      if (entry.notification === notification) return true;
    }
    return false;
  }

  private handleCallEnded(notification: PushCallEndedNotification): void {
    this.clearPendingByCallId(notification.callId);
    if (this.answeredCallTimers.has(notification.callId)) {
      return;
    }
    this.markCallEnded(notification.callId);
    this.emit('callEndedPush', notification);
  }

  private clearPendingByCallId(callId: string): void {
    const entry = this.pendingByCallId.get(callId);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.pendingByCallId.delete(callId);
  }

  private markCallEnded(callId: string): void {
    this.remember(this.endedCallTimers, callId);
  }

  /**
   * Takes the oldest pending wake that carried no Call-ID, stopping its timer
   * and remembering it for the wake window so a late copy does not arm again.
   * An INVITE consumes one waiting call, leaving later anonymous wakes armed.
   */
  private consumeOldestAnonymousWake(): void {
    const entry = this.anonymousWakes.values().next().value as PendingWakeEntry | undefined;
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.anonymousWakes.delete(entry);
    this.rememberConsumedAnonymousWake(entry.notification);
    this.onAnonymousWakeConsumed?.(entry.notification);
  }

  private rememberConsumedAnonymousWake(notification: PushIncomingCallNotification): void {
    const entry: ConsumedAnonymousWake = {
      notification,
      timer: setTimeout(() => {
        this.consumedAnonymousWakes.delete(entry);
      }, ENDED_CALL_RETENTION_MS),
    };
    this.consumedAnonymousWakes.add(entry);
  }

  private remember(timers: Map<string, ReturnType<typeof setTimeout>>, callId: string): void {
    clearTimeout(timers.get(callId));
    timers.set(callId, setTimeout(() => timers.delete(callId), ENDED_CALL_RETENTION_MS));
  }

  private reportError(error: unknown): void {
    if (this.onError) {
      this.onError(error);
    }
  }
}
