// Platform-agnostic push notification types for mobile wake-up (RFC 8599).
//
// The SDK has no dependency on Capacitor or any native push plugin: mobile
// applications (Capacitor, React Native, Cordova, or custom native shells)
// supply a PushAdapter that bridges FCM / APNs PushKit into the SDK.

/**
 * Push notification provider carried in RFC 8599 `pn-provider`.
 *
 * - `apns`: Apple Push Notification service (PushKit VoIP token on iOS).
 * - `fcm`: Firebase Cloud Messaging (high-priority data-only token on Android).
 */
export type PushProvider = 'apns' | 'fcm';

/**
 * Device push registration attached to SIP REGISTER Contact URIs as RFC 8599
 * `pn-provider`, `pn-prid`, and optional `pn-param` URI parameters.
 */
export interface PushRegistration {
  /** Push service (`apns` or `fcm`). */
  readonly provider: PushProvider;
  /** Device push token carried in `pn-prid`. */
  readonly token: string;
  /** Optional app/topic identifier carried in `pn-param` (e.g. `.voip` topic or FCM project number). */
  readonly param?: string | undefined;
}

/**
 * Normalized incoming-call wake notification sent when the platform parks an
 * INVITE for a sleeping mobile registration.
 */
export interface PushIncomingCallNotification {
  readonly type: 'incoming_call';
  /** SIP Call-ID of the parked INVITE, used to match and deduplicate the wake. */
  readonly callId?: string | undefined;
  /** Caller number / identity from the INVITE From URI. */
  readonly callerNumber?: string | undefined;
  /** Caller display name from the INVITE From header, when present. */
  readonly callerName?: string | undefined;
  /** STIR/SHAKEN verification status (`X-Twilio-VerStat`), when present. */
  readonly verStat?: string | undefined;
}

/**
 * Normalized call-ended notification sent when a pushed call was answered
 * elsewhere, cancelled, or timed out before the woken device received a SIP branch.
 */
export interface PushCallEndedNotification {
  readonly type: 'call_ended';
  /** SIP Call-ID of the ended call. */
  readonly callId: string;
  /** Why the call ended (`answered`, `cancelled`, `timeout`, or platform-defined). */
  readonly reason?: string | undefined;
  /** Caller number / identity, when included. */
  readonly callerNumber?: string | undefined;
}

/**
 * Push notification payloads relevant to voice call wake-up.
 */
export type PushNotification = PushIncomingCallNotification | PushCallEndedNotification;

/**
 * Unsubscribe function returned by adapter event subscriptions.
 */
export type PushUnsubscribe = () => void;

/**
 * Optional push adapter supplied by a mobile host (such as a Capacitor app).
 * The SDK never imports Capacitor; callers adapt their push plugin to this seam.
 */
export interface PushAdapter {
  /**
   * Returns the device's current push registration, or null when push is
   * disabled or a token has not been issued yet.
   */
  getRegistration(): PushRegistration | null | Promise<PushRegistration | null>;

  /**
   * Subscribes to push token updates (initial issuance, rotation, or opt-out
   * with `null`). May return an unsubscribe callback.
   */
  onTokenChange?(listener: (registration: PushRegistration | null) => void): PushUnsubscribe | void;

  /**
   * Subscribes to push payloads delivered to the app (either normalized
   * `PushNotification` objects or raw FCM / APNs key-value data maps).
   * May return an unsubscribe callback.
   */
  onNotification?(listener: (payload: PushNotification | Record<string, unknown>) => void): PushUnsubscribe | void;
}

/**
 * Structural subset of sip.js's URI parameter interface used to annotate a
 * UserAgent's Contact URI without coupling the push module to sip.js at runtime.
 */
export interface PushContactUri {
  setParam(key: string, value?: string | null): void;
  getParam(key: string): string | null | undefined;
  deleteParam(key: string): unknown;
}
