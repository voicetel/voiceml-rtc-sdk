// Lane 2 of the model-based state-machine tests: the same executable model
// (model.ts) driven through the real SIP transport against the fake
// registrar — no network sockets, no browser APIs. The wire completes some
// transitions by itself (a connect() is rung and answered by the registrar),
// so one applied action stands for a small composition of model steps. The
// randomized, seeded sequences are shorter here: every step is a SIP
// exchange, and the fast lane covers the interleavings at scale.

import { describe, it } from 'vitest';
import type { Call } from '../../src/call.js';
import { Device } from '../../src/device.js';
import { SipTransport } from '../../src/sip/sip-transport.js';
import { FakeRegistrar } from '../helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from '../helpers/fake-transport.js';
import type { DeviceModel, Step, TokenId } from './model.js';
import { ACCEPT_CODE, REGISTER_CODE, UNREGISTER_CODE, freshModel, step } from './model.js';
import type { Driver, Rig } from './run.js';
import { runSequence } from './run.js';
import { mulberry32, pick, type Rng } from './random.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const TOKEN_A = tokenExpiringAt((NOW + HOUR) / 1000, 'alice', 'AC11111111111111111111111111111111');
const TOKEN_B = tokenExpiringAt((NOW + HOUR) / 1000, 'alice', 'AC99999999999999999999999999999999');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.example.com/ws';
const TO = '+18005550123';
const OUTGOING_SID = 'CA44444444444444444444444444444444';
const INCOMING_SID = 'CA22222222222222222222222222222222';

interface SipRig extends Rig {
  device: Device;
  registrar: FakeRegistrar;
  deviceEvents: string[];
  /** Calls the SDK exposed that the runner has not matched to a model id yet. */
  unbound: Array<{ call: Call; events: string[] }>;
  records: Map<number, { call: Call; events: string[] }>;
}

/** The actions a wire can carry, and that this lane's model composes. */
type SipAction =
  | { kind: 'register'; fail: boolean }
  | { kind: 'unregister' }
  | { kind: 'connect'; answer: boolean }
  | { kind: 'incoming' }
  | { kind: 'accept'; call: number }
  | { kind: 'reject'; call: number }
  | { kind: 'ignore'; call: number }
  | { kind: 'cancel'; call: number }
  | { kind: 'mute'; call: number; muted: boolean }
  | { kind: 'disconnect'; call: number }
  | { kind: 'hangup'; call: number }
  | { kind: 'destroy' };

function recordCallEvents(call: Call, events: string[]): void {
  call.on('accept', () => events.push('accept'));
  call.on('cancel', () => events.push('cancel'));
  call.on('disconnect', () => events.push('disconnect'));
  call.on('reject', () => events.push('reject'));
  call.on('reconnected', () => events.push('reconnected'));
  call.on('ringing', (hasEarlyMedia) => events.push(`ringing:${hasEarlyMedia}`));
  call.on('mute', (isMuted) => events.push(`mute:${isMuted}`));
  call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
  call.on('error', (error) => events.push(`error:${error.code}`));
  call.on('messageSent', () => events.push('messageSent'));
  call.on('messageReceived', () => events.push('messageReceived'));
}

/** Records a call from the moment the SDK exposes it: the wire can raise its first events at once. */
function startRecord(call: Call): { call: Call; events: string[] } {
  const events: string[] = [];
  recordCallEvents(call, events);

  return { call, events };
}

function callOf(rig: SipRig, id: number): Call {
  const record = rig.records.get(id);
  if (!record) {
    throw new Error(`no call with model id ${id}`);
  }

  return record.call;
}

const APPLY: { [K in SipAction['kind']]: (rig: SipRig, action: Extract<SipAction, { kind: K }>) => Promise<unknown> | null } = {
  register(rig, action) {
    rig.registrar.script.registerReject = action.fail
      ? { status: 503, reason: 'Service Unavailable' }
      : undefined;

    return rig.device.register();
  },

  unregister(rig) {
    return rig.device.unregister();
  },

  connect(rig, action) {
    rig.registrar.script.inviteBehavior = action.answer
      ? { mode: 'answer', ringCode: 180, ringWithSdp: false, callSid: OUTGOING_SID }
      : { mode: 'ring-only', ringCode: 180, ringWithSdp: false, callSid: OUTGOING_SID };

    const placed = rig.device.connect({ params: { To: TO } });
    const recorded = placed.then((call) => {
      rig.unbound.push(startRecord(call));

      return call;
    });
    recorded.catch(() => undefined);

    return recorded;
  },

  incoming(rig) {
    rig.registrar.sendIncomingInvite({ callSid: INCOMING_SID });

    return null;
  },

  accept(rig, action) {
    callOf(rig, action.call).accept();

    return null;
  },

  reject(rig, action) {
    callOf(rig, action.call).reject();

    return null;
  },

  ignore(rig, action) {
    callOf(rig, action.call).ignore();

    return null;
  },

  cancel(rig) {
    rig.registrar.sendIncomingCancel();

    return null;
  },

  mute(rig, action) {
    callOf(rig, action.call).mute(action.muted);

    return null;
  },

  disconnect(rig, action) {
    callOf(rig, action.call).disconnect();

    return null;
  },

  hangup(rig, action) {
    const call = callOf(rig, action.call);
    rig.registrar.sendRemoteBye(call.direction === 'INCOMING' ? 'incoming' : 'outgoing');

    return null;
  },

  destroy(rig) {
    rig.device.destroy();

    return null;
  },
};

function apply(rig: SipRig, action: SipAction): Promise<unknown> | null {
  const handler = APPLY[action.kind] as (rig: SipRig, action: SipAction) => Promise<unknown> | null;

  return handler(rig, action);
}

/** The model steps one wire action stands for. */
const PREDICT: { [K in SipAction['kind']]: (model: DeviceModel, action: Extract<SipAction, { kind: K }>) => Step[] } = {
  register(model, action) {
    return [step(model, { kind: 'register', fail: action.fail, code: REGISTER_CODE })];
  },

  unregister(model) {
    return [step(model, { kind: 'unregister', fail: false, code: UNREGISTER_CODE })];
  },

  connect(model, action) {
    const after = step(model, { kind: 'connect' });
    if (after.outcome.promise?.kind !== 'resolve') {
      return [after];
    }
    const id = after.outcome.promise.callId!;
    const ringing = step(after.model, { kind: 'ring', call: id, earlyMedia: false });
    if (!action.answer) {
      return [after, ringing];
    }

    return [after, ringing, step(ringing.model, { kind: 'answer', call: id })];
  },

  incoming(model) {
    return [step(model, { kind: 'incoming', callSid: true })];
  },

  accept(model, action) {
    const pending = model.calls.find((call) => call.id === action.call)?.status === 'pending';
    const after = step(model, { kind: 'accept', call: action.call, fail: false, code: ACCEPT_CODE });
    // Once accepted, the wire answers it: the media opens by itself.
    return pending ? [after, step(after.model, { kind: 'answer', call: action.call })] : [after];
  },

  reject(model, action) {
    return [step(model, { kind: 'reject', call: action.call })];
  },

  ignore(model, action) {
    return [step(model, { kind: 'ignore', call: action.call })];
  },

  cancel(model, action) {
    return [step(model, { kind: 'cancel', call: action.call })];
  },

  mute(model, action) {
    return [step(model, { kind: 'mute', call: action.call, muted: action.muted })];
  },

  disconnect(model, action) {
    return [step(model, { kind: 'disconnect', call: action.call })];
  },

  hangup(model, action) {
    return [step(model, { kind: 'hangup', call: action.call })];
  },

  destroy(model) {
    return [step(model, { kind: 'destroy' })];
  },
};

function predict(model: DeviceModel, action: SipAction): Step[] {
  const handler = PREDICT[action.kind] as (model: DeviceModel, action: SipAction) => Step[];

  return handler(model, action);
}

/**
 * The actions this lane may pick. `incoming` needs an open socket, and no
 * pending invitation may already exist: the fake registrar targets its
 * latest dialog, so two of a kind would make hangup and cancel ambiguous.
 */
function candidates(model: DeviceModel): SipAction[] {
  const actions: SipAction[] = [];
  const pending = model.calls.some((call) => call.status === 'pending');

  if (model.state !== 'destroyed') {
    actions.push({ kind: 'register', fail: false }, { kind: 'unregister' });
    actions.push({ kind: 'connect', answer: true }, { kind: 'connect', answer: false });
    if (model.state === 'unregistered') {
      actions.push({ kind: 'register', fail: true });
    }
    if (model.state === 'registered' && !pending) {
      actions.push({ kind: 'incoming' });
    }
    actions.push({ kind: 'destroy' });
  }

  for (const call of model.calls) {
    actions.push(
      { kind: 'accept', call: call.id },
      { kind: 'reject', call: call.id },
      { kind: 'ignore', call: call.id },
      { kind: 'disconnect', call: call.id },
      { kind: 'mute', call: call.id, muted: true },
      { kind: 'mute', call: call.id, muted: false },
    );
    if (call.status === 'pending') {
      actions.push({ kind: 'cancel', call: call.id });
    } else if (call.status === 'open') {
      // A remote BYE only makes sense for an established dialog; a call
      // that still rings is cancelled on the wire instead.
      actions.push({ kind: 'hangup', call: call.id });
    }
  }

  return actions;
}

/** A random sequence of wire actions, ending in destroy() when needed. */
function sequenceOf(rng: Rng, length: number): SipAction[] {
  const actions: SipAction[] = [];
  let model = freshModel(false);

  while (actions.length < length && model.state !== 'destroyed') {
    actions.push(pick(rng, candidates(model)));
    const steps = predict(model, actions[actions.length - 1]);
    model = steps[steps.length - 1].model;
  }

  if (model.state !== 'destroyed') {
    actions.push({ kind: 'destroy' });
  }

  return actions;
}

const driver: Driver<SipRig> = {
  make(allowBusy) {
    const registrar = new FakeRegistrar(DOMAIN);
    const transport = new SipTransport({
      server: SERVER,
      domain: DOMAIN,
      dtmfPauseMs: 25,
      reconnectMinMs: 100,
      reconnectMaxMs: 400,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    const device = new Device(TOKEN_A, { transport, allowIncomingWhileBusy: allowBusy });
    const deviceEvents: string[] = [];
    const unbound: SipRig['unbound'] = [];

    device.on('registering', () => deviceEvents.push('registering'));
    device.on('registered', () => deviceEvents.push('registered'));
    device.on('unregistered', () => deviceEvents.push('unregistered'));
    device.on('destroyed', () => deviceEvents.push('destroyed'));
    device.on('tokenWillExpire', () => deviceEvents.push('tokenWillExpire'));
    device.on('incoming', (call) => {
      deviceEvents.push('incoming');
      unbound.push(startRecord(call));
    });
    device.on('error', (error) => deviceEvents.push(`error:${error.code}`));

    return { device, registrar, deviceEvents, unbound, records: new Map() };
  },

  tokenOf(id: TokenId): string {
    return id === 'A' ? TOKEN_A : TOKEN_B;
  },

  flush: async () => {
    // Several rounds: a wire exchange chains microtasks through more than
    // one timer turn (challenge, retry, response, session teardown).
    for (let round = 0; round < 3; round += 1) {
      for (let turn = 0; turn < 64; turn += 1) {
        await Promise.resolve();
      }
      await settled();
    }
  },

  deviceEvents: (rig) => rig.deviceEvents,

  callEvents: (rig, id) => rig.records.get(id)?.events ?? [],

  callFor: (rig, id) => rig.records.get(id)?.call,

  trackCall(rig, call, id) {
    const position = rig.unbound.findIndex((entry) => entry.call === call);
    if (position < 0) {
      throw new Error(`the SDK exposed a call the lane did not create (model id ${id})`);
    }
    const entry = rig.unbound[position];
    rig.unbound.splice(position, 1);
    rig.records.set(id, entry);
  },

  state: (rig) => rig.device.state,
  busy: (rig) => rig.device.isBusy,
  token: (rig) => rig.device.token,
  calls: (rig) => rig.device.calls,

  assertExtras() {
    // The wire has no counters this lane compares: the events and states are
    // the observable contract, and the transport's side effects are lane 1's.
  },

  dispose(rig) {
    rig.device.destroy();
  },
};

/** Runs `count` sequences from one seed, each a fresh rig. */
async function runOne(seed: number, count: number): Promise<void> {
  const rng: Rng = mulberry32(seed);
  for (let n = 0; n < count; n += 1) {
    await runSequence(driver, rng, false, (length) => {
      const actions = sequenceOf(rng, length);
      return actions.map((action) => ({
        label: `${action.kind} ${JSON.stringify(action)}`,
        apply: (rig) => apply(rig, action),
        predict: (model) => predict(model, action),
      }));
    });
  }
}

describe('the model against the SDK over the fake registrar', () => {
  // Fifty fresh SIP rigs under V8 coverage can exceed Vitest's 5 s default
  // on a busy CI worker. Keep a bounded limit with headroom for that load.
  const timeout = 20_000;

  it('matches for seed 0x243f6a88', async () => {
    await runOne(0x243f6a88, 50);
  }, timeout);

  it('matches for seed 0x13198a2e', async () => {
    await runOne(0x13198a2e, 50);
  }, timeout);
});
