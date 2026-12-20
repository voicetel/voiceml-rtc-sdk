// Multi-call controls: additive, capability-detected device controls over the
// signalling the platform supports today. The platform carries more than one
// SIP dialog for a device (a second call placed or answered while another is
// up), holds a call with an in-dialog re-INVITE, and takes a call over with
// the connectToken credential. It offers no in-dialog transfer and no
// conference mixing to the browser, so those controls report unsupported.

import type { Call } from './call.js';
import type { Transport } from './transport.js';

/**
 * The control names a Device reports on its `capabilities`.
 */
export type CallControlName =
  | 'hold'
  | 'multiCall'
  | 'callWaiting'
  | 'swap'
  | 'consult'
  | 'cancelConsult'
  | 'completeTransfer'
  | 'threeWay'
  | 'deviceHandoff'
  | 'mediaHandoff';

/**
 * Whether one control is available, and why it is not when it is not.
 */
export interface CallControlCapability {
  readonly supported: boolean;
  readonly reason?: string | undefined;
}

/**
 * What controls the device and its transport can carry. A control that is
 * not supported is reported here and returns an `unsupported` result from
 * its method; the SDK does not emulate it.
 */
export type DeviceCallCapabilities = Readonly<Record<CallControlName, CallControlCapability>>;

/** A control that completed. `value` carries the call or other result when there is one. */
export interface CallControlSuccess<T = void> {
  readonly status: 'ok';
  readonly value?: T | undefined;
}

/** A control the platform or transport cannot carry. Nothing was changed. */
export interface CallControlUnsupported {
  readonly status: 'unsupported';
  readonly reason: string;
}

/** What a new call control returns. */
export type CallControlResult<T = void> = CallControlSuccess<T> | CallControlUnsupported;

const NO_HOLD = 'This transport cannot hold a call.';
const NO_MULTI_CALL = 'This transport cannot carry more than one call at a time.';
const NO_MEDIA_HANDOFF = 'This transport cannot move call audio between calls.';
const NO_DEVICE_HANDOFF = 'This transport cannot hand a call to another device.';
const NO_TRANSFER = 'The platform signalling supported by this SDK has no transfer operation; transfer is coordinated by the application.';
const NO_THREE_WAY = 'Mixing three parties requires a platform bridge; two separate calls on this device cannot become a three-way call.';

function supported(): CallControlCapability {
  return Object.freeze({ supported: true });
}

function unsupportedReason(reason: string): CallControlCapability {
  return Object.freeze({ supported: false, reason });
}

function availability(available: boolean, reason: string): CallControlCapability {
  return available ? supported() : unsupportedReason(reason);
}

interface AvailableControls {
  readonly hold: boolean;
  readonly multiCall: boolean;
  readonly consult: boolean;
  readonly mediaHandoff: boolean;
  readonly deviceHandoff: boolean;
}

function availableControls(transport: Transport): AvailableControls {
  const capabilities = transport.capabilities;
  const hold = capabilities?.hold !== false;
  const multiCall = capabilities?.multiCall === true;
  const consult = hold && multiCall;
  return {
    hold,
    multiCall,
    consult,
    mediaHandoff: consult && capabilities?.mediaHandoff === true,
    deviceHandoff: capabilities?.deviceHandoff === true,
  };
}

/**
 * The controls available on a device with this transport. Multi-call
 * controls need a transport that declares `capabilities.multiCall`; the
 * built-in SIP transport does. A transport that declares nothing keeps the
 * existing single-call behaviour and reports the new controls unsupported.
 */
export function deviceCallCapabilities(transport: Transport): DeviceCallCapabilities {
  const available = availableControls(transport);
  return Object.freeze({
    hold: availability(available.hold, NO_HOLD),
    multiCall: availability(available.multiCall, NO_MULTI_CALL),
    callWaiting: availability(available.multiCall, NO_MULTI_CALL),
    swap: availability(available.consult, NO_MULTI_CALL),
    consult: availability(available.consult, NO_MULTI_CALL),
    cancelConsult: availability(available.consult, NO_MULTI_CALL),
    completeTransfer: unsupportedReason(NO_TRANSFER),
    threeWay: unsupportedReason(NO_THREE_WAY),
    deviceHandoff: availability(available.deviceHandoff, NO_DEVICE_HANDOFF),
    mediaHandoff: availability(available.mediaHandoff, NO_MEDIA_HANDOFF),
  });
}

/** An `ok` result, before the kind of call control is erased into a promise. */
export function controlOk<T = void>(): CallControlSuccess<T> {
  return { status: 'ok' };
}

/** A result carrying a value, such as the call a control returned. */
export function controlValue<T>(value: T): CallControlSuccess<T> {
  return { status: 'ok', value };
}

/** An `unsupported` result for a control this transport or signalling cannot express. */
export function controlUnsupported(reason: string): CallControlUnsupported {
  return { status: 'unsupported', reason };
}

/** Whether a call can be held, swapped or resumed: it is open or reconnecting. */
export function callIsOpen(call: Call): boolean {
  const status = call.status();
  return status === 'open' || status === 'reconnecting';
}
