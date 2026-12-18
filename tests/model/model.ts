// The Device and Call state machines of docs/state-machines.md as executable
// models. Pure functions: the runner applies the same action to the real SDK
// and to this model, and the two observable streams must match exactly —
// states, events (in order), promise outcomes, thrown errors, and the
// transport's side effects.
//
// Nothing here imports from src/: the model is written from the documented
// tables, not from the code it checks. No step mutates its input.

import type { Rng } from './random.js';
import { int, pick } from './random.js';

export type DeviceState = 'unregistered' | 'registering' | 'registered' | 'destroyed';
export type CallStatus = 'pending' | 'connecting' | 'ringing' | 'open' | 'reconnecting' | 'closed';

/** The tokens the runner hands out, by name. */
export type TokenId = 'A' | 'B';

export interface CallModel {
  id: number;
  direction: 'INCOMING' | 'OUTGOING';
  status: CallStatus;
  muted: boolean;
  hasCallSid: boolean;
  /** Whether the call has opened once: `accept` is raised once only. */
  wasConnected: boolean;
  // What the call asked its transport, for the runner to compare.
  rejected: number;
  accepted: number;
  disconnected: number;
  ignored: number;
  digits: string[];
  messages: number;
}

export interface DeviceModel {
  state: DeviceState;
  /** The public calls, in `device.calls` order. A closed call leaves it. */
  calls: CallModel[];
  token: TokenId;
  allowBusy: boolean;
  nextId: number;
}

export function freshModel(allowBusy: boolean): DeviceModel {
  return { state: 'unregistered', calls: [], token: 'A', allowBusy, nextId: 1 };
}

// The error codes the runner sets, by name, so a prediction can name them.
// A refused registration is a signalling fault, not a call destination's.
export const REGISTER_CODE = 53000;
export const UNREGISTER_CODE = 53000;
export const ACCEPT_CODE = 31402;
export const CALL_CODE = 31000;
// Not a token-fault code: those are the device's, and it re-raises them.
export const SEND_CODE = 31400;
export const DEVICE_CODE = 31005;

export type Action =
  | { kind: 'register'; fail: boolean; code: number }
  | { kind: 'unregister'; fail: boolean; code: number }
  | { kind: 'connect' }
  | { kind: 'updateToken'; token: TokenId; unreadable: boolean; bad: boolean }
  | { kind: 'updateOptions'; allowBusy: boolean }
  | { kind: 'destroy' }
  | { kind: 'drop' }
  | { kind: 'refuse'; code: number }
  | { kind: 'incoming'; callSid: boolean }
  | { kind: 'accept'; call: number; fail: boolean; code: number }
  | { kind: 'reject'; call: number }
  | { kind: 'rejectBad'; call: number }
  | { kind: 'ignore'; call: number }
  | { kind: 'disconnect'; call: number }
  | { kind: 'mute'; call: number; muted: boolean }
  | { kind: 'ring'; call: number; earlyMedia: boolean }
  | { kind: 'answer'; call: number }
  | { kind: 'hangup'; call: number }
  | { kind: 'hangupError'; call: number; code: number; mediaFailure: boolean }
  | { kind: 'cancel'; call: number }
  | { kind: 'mediaLost'; call: number; code: number }
  | { kind: 'recovered'; call: number }
  | { kind: 'digits'; call: number; text: string; fail: boolean; code: number }
  | { kind: 'digitsBad'; call: number }
  | { kind: 'sendMessage'; call: number; fail: boolean; code: number }
  | { kind: 'fail'; call: number; code: number };

/** How a promise-returning method settles. */
export type PromiseOutcome =
  | { kind: 'resolve'; callId?: number }
  | { kind: 'reject'; invalid?: true; code?: number };

export interface Outcome {
  /** The method itself threw synchronously. */
  throw?: 'invalid-argument' | 'invalid-state';
  /** The promise the method returned, when it returns one. */
  promise?: PromiseOutcome;
}

export interface Step {
  model: DeviceModel;
  /** Additions to the device event stream, in order. */
  device: string[];
  /** Additions to each call's event stream, in order, by call id. */
  callEvents: Record<number, string[]>;
  outcome: Outcome;
}

const CAN_DISCONNECT: readonly CallStatus[] = ['connecting', 'ringing', 'open', 'reconnecting'];

/** Whether the device is on a call: any public call that is not pending. */
function busy(model: DeviceModel): boolean {
  return model.calls.some((call) => call.status !== 'pending');
}

function same(model: DeviceModel): Step {
  return { model, device: [], callEvents: {}, outcome: {} };
}

function invalidState(model: DeviceModel): Step {
  return { model, device: [], callEvents: {}, outcome: { promise: { kind: 'reject', invalid: true } } };
}

function callStep(model: DeviceModel, id: number, ...events: string[]): Step {
  return { model, device: [], callEvents: { [id]: events }, outcome: {} };
}

function callById(model: DeviceModel, id: number): CallModel | undefined {
  return model.calls.find((call) => call.id === id);
}

/** Replaces one call with its edited copy; `null` drops it, as closing does. */
function editCall(
  model: DeviceModel,
  id: number,
  edit: (call: CallModel) => CallModel | null,
): { model: DeviceModel; call: CallModel | undefined } {
  const found = callById(model, id);
  if (!found) {
    return { model, call: undefined };
  }

  const next = edit({ ...found });
  const calls = model.calls.flatMap((call) => (call.id === id ? (next === null ? [] : [next]) : [call]));

  return { model: { ...model, calls }, call: next ?? undefined };
}

function newCall(model: DeviceModel, direction: 'INCOMING' | 'OUTGOING', status: CallStatus, hasCallSid: boolean): { model: DeviceModel; call: CallModel } {
  const call: CallModel = {
    id: model.nextId,
    direction,
    status,
    muted: false,
    hasCallSid,
    wasConnected: false,
    rejected: 0,
    accepted: 0,
    disconnected: 0,
    ignored: 0,
    digits: [],
    messages: 0,
  };

  return { model: { ...model, calls: [...model.calls, call], nextId: model.nextId + 1 }, call };
}

function register(model: DeviceModel, action: Extract<Action, { kind: 'register' }>): Step {
  if (model.state !== 'unregistered') {
    return invalidState(model);
  }

  const device = action.fail
    ? ['registering', 'unregistered', `error:${action.code}`]
    : ['registering', 'registered'];
  const promise: PromiseOutcome = action.fail
    ? { kind: 'reject', code: action.code }
    : { kind: 'resolve' };

  return { model: { ...model, state: action.fail ? 'unregistered' : 'registered' }, device, callEvents: {}, outcome: { promise } };
}

function unregister(model: DeviceModel, action: Extract<Action, { kind: 'unregister' }>): Step {
  if (model.state !== 'registered') {
    return invalidState(model);
  }

  if (action.fail) {
    return { model, device: [`error:${action.code}`], callEvents: {}, outcome: { promise: { kind: 'reject', code: action.code } } };
  }

  return { model: { ...model, state: 'unregistered' }, device: ['unregistered'], callEvents: {}, outcome: { promise: { kind: 'resolve' } } };
}

function connect(model: DeviceModel): Step {
  if (model.state === 'destroyed' || busy(model)) {
    return invalidState(model);
  }

  // Pending invitations are silently ignored by the outgoing call.
  const { model: next, call } = newCall(model, 'OUTGOING', 'connecting', false);
  const calls = next.calls.filter((pending) => pending.status !== 'pending');

  return { model: { ...next, calls }, device: [], callEvents: {}, outcome: { promise: { kind: 'resolve', callId: call.id } } };
}

function updateToken(model: DeviceModel, action: Extract<Action, { kind: 'updateToken' }>): Step {
  if (model.state === 'destroyed') {
    return { model, device: [], callEvents: {}, outcome: { throw: 'invalid-state' } };
  }

  if (action.bad) {
    return { model, device: [], callEvents: {}, outcome: { throw: 'invalid-argument' } };
  }

  if (action.token === model.token) {
    // The token in use given again: nothing to change, nothing to say.
    return same(model);
  }

  if (action.unreadable) {
    // The transport cannot read it: the device keeps its token and says so
    // after the method has returned.
    return { model, device: ['error:20101'], callEvents: {}, outcome: {} };
  }

  return { model: { ...model, token: action.token }, device: [], callEvents: {}, outcome: {} };
}

function updateOptions(model: DeviceModel, action: Extract<Action, { kind: 'updateOptions' }>): Step {
  if (model.state === 'destroyed') {
    return { model, device: [], callEvents: {}, outcome: { throw: 'invalid-state' } };
  }

  return { model: { ...model, allowBusy: action.allowBusy }, device: [], callEvents: {}, outcome: {} };
}

function destroy(model: DeviceModel): Step {
  if (model.state === 'destroyed') {
    return same(model);
  }

  const callEvents: Record<number, string[]> = {};
  // Incoming calls that were not answered are declined; the others are ended.
  const pending: number[] = [];
  const active: number[] = [];
  for (const call of model.calls) {
    if (call.status === 'pending') {
      pending.push(call.id);
      (callEvents[call.id] ??= []).push('reject');
    } else {
      active.push(call.id);
      (callEvents[call.id] ??= []).push('disconnect');
    }
  }

  const device: string[] = [];
  if (model.state === 'registering' || model.state === 'registered') {
    device.push('unregistered');
  }
  device.push('destroyed');

  return { model: { ...model, state: 'destroyed', calls: [] }, device, callEvents, outcome: {} };
}

function drop(model: DeviceModel): Step {
  if (model.state === 'registering' || model.state === 'registered') {
    return { model: { ...model, state: 'unregistered' }, device: ['unregistered'], callEvents: {}, outcome: {} };
  }

  return same(model);
}

function refuse(model: DeviceModel, code: number): Step {
  if (model.state === 'destroyed') {
    return same(model);
  }

  return { model, device: [`error:${code}`], callEvents: {}, outcome: {} };
}

function incoming(model: DeviceModel, callSid: boolean): Step {
  if (model.state === 'destroyed' || (busy(model) && !model.allowBusy)) {
    return same(model);
  }

  return { model: newCall(model, 'INCOMING', 'pending', callSid).model, device: ['incoming'], callEvents: {}, outcome: {} };
}

/** How many earlier calls of the list the accepted call keeps ahead of it. */
function keptBeforeIndex(model: DeviceModel, id: number): number {
  let kept = 0;
  for (const call of model.calls) {
    if (call.id === id) {
      return kept;
    }
    if (!CAN_DISCONNECT.includes(call.status)) {
      kept += 1;
    }
  }

  return kept;
}

function accept(model: DeviceModel, id: number, fail: boolean, code: number): Step {
  const found = callById(model, id);
  if (!found || found.status !== 'pending') {
    return same(model);
  }

  const callEvents: Record<number, string[]> = {};
  const calls: CallModel[] = [];

  // The accepted call keeps its place in the device's list; an active call
  // it replaces is ended.
  for (const call of model.calls) {
    if (call.id === id) {
      continue;
    }

    if (CAN_DISCONNECT.includes(call.status)) {
      (callEvents[call.id] ??= []).push('disconnect');
    } else {
      calls.push(call);
    }
  }

  const accepted: CallModel = { ...found, status: 'connecting', accepted: found.accepted + 1 };
  if (fail) {
    // The media could not be set up: the call ends and then says why.
    (callEvents[id] ??= []).push('disconnect', `error:${code}`);
  } else {
    calls.splice(keptBeforeIndex(model, id), 0, accepted);
  }

  return { model: { ...model, calls }, device: [], callEvents, outcome: {} };
}

function reject(model: DeviceModel, id: number): Step {
  const edited = editCall(model, id, (call) => {
    if (call.status !== 'pending') {
      return call;
    }
    return { ...call, rejected: call.rejected + 1 };
  });
  if (!edited.call || edited.call.status !== 'pending') {
    return same(model);
  }

  // Declined: told to the caller and gone from the device.
  const dropped = edited.model.calls.filter((call) => call.id !== id);

  return callStep({ ...edited.model, calls: dropped }, id, 'reject');
}

function ignore(model: DeviceModel, id: number): Step {
  const edited = editCall(model, id, (call) => {
    if (call.status !== 'pending') {
      return call;
    }
    return { ...call, ignored: call.ignored + 1 };
  });
  if (!edited.call || edited.call.status !== 'pending') {
    return same(model);
  }

  const dropped = edited.model.calls.filter((call) => call.id !== id);

  return same({ ...edited.model, calls: dropped });
}

function disconnect(model: DeviceModel, id: number): Step {
  const found = callById(model, id);
  if (!found || !CAN_DISCONNECT.includes(found.status)) {
    return same(model);
  }

  const dropped = model.calls.filter((call) => call.id !== id);

  return callStep({ ...model, calls: dropped }, id, 'disconnect');
}

function mute(model: DeviceModel, id: number, muted: boolean): Step {
  const found = callById(model, id);
  if (!found || found.muted === muted) {
    return same(model);
  }

  const calls = model.calls.map((call) => (call.id === id ? { ...call, muted } : call));

  return callStep({ ...model, calls }, id, `mute:${muted}`);
}

function ring(model: DeviceModel, id: number, earlyMedia: boolean): Step {
  const found = callById(model, id);
  if (!found || (found.status !== 'connecting' && found.status !== 'ringing')) {
    return same(model);
  }

  const calls = model.calls.map((call) => (call.id === id ? { ...call, status: 'ringing' as CallStatus } : call));

  return callStep({ ...model, calls }, id, `ringing:${earlyMedia}`);
}

function answer(model: DeviceModel, id: number): Step {
  const found = callById(model, id);
  if (!found || found.status === 'open') {
    return same(model);
  }

  const calls = model.calls.map((call) =>
    call.id === id ? { ...call, status: 'open' as CallStatus, hasCallSid: true, wasConnected: true } : call,
  );

  return callStep({ ...model, calls }, id, 'accept');
}

function hangup(model: DeviceModel, id: number, code: number | undefined, mediaFailure: boolean): Step {
  const found = callById(model, id);
  if (!found) {
    return same(model);
  }

  const dropped = model.calls.filter((call) => call.id !== id);
  // The far side ended the call. The reason is told before the end, except
  // the media failing here for good, which ends first and tells after.
  const events = code === undefined
    ? ['disconnect']
    : mediaFailure
      ? ['disconnect', `error:${code}`]
      : [`error:${code}`, 'disconnect'];

  return callStep({ ...model, calls: dropped }, id, ...events);
}

function cancel(model: DeviceModel, id: number): Step {
  const found = callById(model, id);
  if (!found) {
    return same(model);
  }

  const dropped = model.calls.filter((call) => call.id !== id);

  return callStep({ ...model, calls: dropped }, id, 'cancel');
}

function mediaLost(model: DeviceModel, id: number, code: number): Step {
  const found = callById(model, id);
  if (!found || (found.status !== 'open' && found.status !== 'reconnecting')) {
    return same(model);
  }

  const calls = model.calls.map((call) =>
    call.id === id ? { ...call, status: 'reconnecting' as CallStatus } : call,
  );

  return callStep({ ...model, calls }, id, `reconnecting:${code}`);
}

function recovered(model: DeviceModel, id: number): Step {
  const found = callById(model, id);
  if (!found || found.status !== 'reconnecting') {
    return same(model);
  }

  // The status is open once the listeners have run.
  const calls = model.calls.map((call) => (call.id === id ? { ...call, status: 'open' as CallStatus } : call));

  return callStep({ ...model, calls }, id, 'reconnected');
}

function digits(model: DeviceModel, action: Extract<Action, { kind: 'digits' }>): Step {
  const found = callById(model, action.call);
  if (!found) {
    return same(model);
  }

  if (action.fail) {
    // The send fails before the transport records it.
    return callStep(model, found.id, `error:${action.code}`);
  }

  const calls = model.calls.map((call) =>
    call.id === found.id ? { ...call, digits: [...call.digits, action.text] } : call,
  );

  return same({ ...model, calls });
}

function sendMessage(model: DeviceModel, action: Extract<Action, { kind: 'sendMessage' }>): Step {
  const found = callById(model, action.call);
  if (!found) {
    return same(model);
  }

  if (!found.hasCallSid) {
    return { model, device: [], callEvents: {}, outcome: { throw: 'invalid-state' } };
  }

  if (action.fail) {
    // The send fails before the transport records it.
    return callStep(model, found.id, `error:${action.code}`);
  }

  const calls = model.calls.map((call) => (call.id === found.id ? { ...call, messages: call.messages + 1 } : call));

  return callStep({ ...model, calls }, found.id, 'messageSent');
}

function failCall(model: DeviceModel, id: number, code: number): Step {
  if (!callById(model, id)) {
    return same(model);
  }

  return callStep(model, id, `error:${code}`);
}

const HANDLERS = {
  register,
  unregister,
  connect,
  updateToken,
  updateOptions,
  destroy,
  drop,
  refuse: (model: DeviceModel, action: Extract<Action, { kind: 'refuse' }>) => refuse(model, action.code),
  incoming: (model: DeviceModel, action: Extract<Action, { kind: 'incoming' }>) => incoming(model, action.callSid),
  accept: (model: DeviceModel, action: Extract<Action, { kind: 'accept' }>) =>
    accept(model, action.call, action.fail, action.code),
  reject: (model: DeviceModel, action: Extract<Action, { kind: 'reject' }>) => reject(model, action.call),
  ignore: (model: DeviceModel, action: Extract<Action, { kind: 'ignore' }>) => ignore(model, action.call),
  disconnect: (model: DeviceModel, action: Extract<Action, { kind: 'disconnect' }>) => disconnect(model, action.call),
  mute: (model: DeviceModel, action: Extract<Action, { kind: 'mute' }>) => mute(model, action.call, action.muted),
  ring: (model: DeviceModel, action: Extract<Action, { kind: 'ring' }>) => ring(model, action.call, action.earlyMedia),
  answer: (model: DeviceModel, action: Extract<Action, { kind: 'answer' }>) => answer(model, action.call),
  hangup: (model: DeviceModel, action: Extract<Action, { kind: 'hangup' }>) => hangup(model, action.call, undefined, false),
  hangupError: (model: DeviceModel, action: Extract<Action, { kind: 'hangupError' }>) =>
    hangup(model, action.call, action.code, action.mediaFailure),
  cancel: (model: DeviceModel, action: Extract<Action, { kind: 'cancel' }>) => cancel(model, action.call),
  mediaLost: (model: DeviceModel, action: Extract<Action, { kind: 'mediaLost' }>) => mediaLost(model, action.call, action.code),
  recovered: (model: DeviceModel, action: Extract<Action, { kind: 'recovered' }>) => recovered(model, action.call),
  digits,
  sendMessage,
  fail: (model: DeviceModel, action: Extract<Action, { kind: 'fail' }>) => failCall(model, action.call, action.code),
  rejectBad: (model: DeviceModel) => ({ model, device: [], callEvents: {}, outcome: { throw: 'invalid-argument' } }),
  digitsBad: (model: DeviceModel) => ({ model, device: [], callEvents: {}, outcome: { throw: 'invalid-argument' } }),
} as const;

/** One action applied to the model: the predicted next state and effects. */
export function step(model: DeviceModel, action: Action): Step {
  // The handlers are a correlated union: each accepts the member of Action
  // its key names, so the call goes through one cast.
  const handler = HANDLERS[action.kind] as unknown as (model: DeviceModel, action: Action) => Step;

  return handler(model, action);
}

// --- generation ---

/** Every action the generator may pick, given the model's state. */
export function candidateActions(model: DeviceModel): Action[] {
  const actions: Action[] = [];
  const other: TokenId = model.token === 'A' ? 'B' : 'A';

  if (model.state === 'destroyed') {
    actions.push(
      { kind: 'destroy' },
      { kind: 'register', fail: false, code: REGISTER_CODE },
      { kind: 'unregister', fail: false, code: UNREGISTER_CODE },
      { kind: 'connect' },
      { kind: 'updateToken', token: other, unreadable: false, bad: false },
      { kind: 'updateToken', token: other, unreadable: false, bad: true },
      { kind: 'updateOptions', allowBusy: !model.allowBusy },
      { kind: 'drop' },
      { kind: 'refuse', code: DEVICE_CODE },
      { kind: 'incoming', callSid: true },
    );

    return actions;
  }

  actions.push(
    { kind: 'register', fail: false, code: REGISTER_CODE },
    { kind: 'register', fail: true, code: REGISTER_CODE },
    { kind: 'unregister', fail: false, code: UNREGISTER_CODE },
    { kind: 'unregister', fail: true, code: UNREGISTER_CODE },
    { kind: 'connect' },
    { kind: 'updateToken', token: model.token, unreadable: false, bad: false },
    { kind: 'updateToken', token: other, unreadable: false, bad: false },
    { kind: 'updateToken', token: other, unreadable: true, bad: false },
    { kind: 'updateToken', token: other, unreadable: false, bad: true },
    { kind: 'updateOptions', allowBusy: !model.allowBusy },
    { kind: 'drop' },
    { kind: 'refuse', code: DEVICE_CODE },
    { kind: 'incoming', callSid: false },
    { kind: 'incoming', callSid: true },
    { kind: 'destroy' },
  );

  for (const call of model.calls) {
    const id = call.id;
    actions.push(
      { kind: 'accept', call: id, fail: false, code: ACCEPT_CODE },
      { kind: 'accept', call: id, fail: true, code: ACCEPT_CODE },
      { kind: 'reject', call: id },
      { kind: 'rejectBad', call: id },
      { kind: 'ignore', call: id },
      { kind: 'disconnect', call: id },
      { kind: 'mute', call: id, muted: true },
      { kind: 'mute', call: id, muted: false },
      { kind: 'ring', call: id, earlyMedia: false },
      { kind: 'ring', call: id, earlyMedia: true },
      { kind: 'answer', call: id },
      { kind: 'hangup', call: id },
      { kind: 'hangupError', call: id, code: CALL_CODE, mediaFailure: false },
      { kind: 'hangupError', call: id, code: CALL_CODE, mediaFailure: true },
      { kind: 'cancel', call: id },
      { kind: 'mediaLost', call: id, code: 53405 },
      { kind: 'mediaLost', call: id, code: 53001 },
      { kind: 'recovered', call: id },
      { kind: 'digits', call: id, text: '5', fail: false, code: SEND_CODE },
      { kind: 'digits', call: id, text: 'w#', fail: true, code: SEND_CODE },
      { kind: 'digitsBad', call: id },
      { kind: 'sendMessage', call: id, fail: false, code: SEND_CODE },
      { kind: 'sendMessage', call: id, fail: true, code: SEND_CODE },
      { kind: 'fail', call: id, code: CALL_CODE },
    );
  }

  return actions;
}

/**
 * A random action sequence of `length` steps, ending in `destroy()` so the
 * device is always torn down. The model is advanced as the sequence grows,
 * so every action names a call that exists at its step.
 */
export function generateSequence(rng: Rng, length: number, allowBusy: boolean): Action[] {
  const actions: Action[] = [];
  let model = freshModel(allowBusy);

  while (actions.length < length) {
    actions.push(pick(rng, candidateActions(model)));
    model = step(model, actions[actions.length - 1]).model;
  }

  if (model.state !== 'destroyed') {
    actions.push({ kind: 'destroy' });
  }

  return actions;
}

/** A sequence length that exercises several calls but stays cheap. */
export function randomLength(rng: Rng): number {
  return int(rng, 8, 22);
}
