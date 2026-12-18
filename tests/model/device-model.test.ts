// Lane 1 of the model-based state-machine tests: the fastest one. The
// documented Device and Call state machines, encoded as an executable model
// (model.ts), are driven with randomized, seeded action sequences against the
// SDK over the network-free transport, and every step must match the model:
// states, event streams, promise outcomes, thrown errors, and the transport's
// side effects. No network, no timers: hundreds of sequences run in seconds.

import { describe, it } from 'vitest';
import type { Call } from '../../src/call.js';
import { Device } from '../../src/device.js';
import { voiceMLError } from '../../src/errors.js';
import { FakeTransport, flushMicrotasks, tokenExpiringAt } from '../helpers/fake-transport.js';
import type { FakeTransportCall } from '../helpers/fake-transport.js';
import type { Action, CallModel, TokenId } from './model.js';
import { generateSequence, step } from './model.js';
import type { Driver, Instruction, Rig } from './run.js';
import { runSequence } from './run.js';
import { mulberry32, type Rng } from './random.js';

// A fixed instant, so no run depends on the day. Both tokens carry the same
// identity: a different one would re-register a real transport, which the
// network-free one does not.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const TOKEN_A = tokenExpiringAt((NOW + HOUR) / 1000, 'alice', 'AC11111111111111111111111111111111');
const TOKEN_B = tokenExpiringAt((NOW + HOUR) / 1000, 'alice', 'AC99999999999999999999999999999999');
const INCOMING_SID = 'CA22222222222222222222222222222222';
const TO = '+18005550123';

interface FakeRig extends Rig {
  device: Device;
  transport: FakeTransport;
  deviceEvents: string[];
  /** Calls the SDK exposed that the runner has not matched to a model id yet. */
  unbound: Array<{ call: Call; fake: FakeTransportCall }>;
  records: Map<number, { call: Call; fake: FakeTransportCall; events: string[] }>;
}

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
  call.on('sample', () => events.push('sample'));
  call.on('volume', () => events.push('volume'));
  call.on('audio', () => events.push('audio'));
  call.on('warning', () => events.push('warning'));
  call.on('warning-cleared', () => events.push('warning-cleared'));
}

function recordOf(rig: FakeRig, id: number): { call: Call; fake: FakeTransportCall } {
  const record = rig.records.get(id);
  if (!record) {
    throw new Error(`no call with model id ${id}`);
  }

  return record;
}

/** What the transport of one call must show, against the model's ledger. */
function mismatches(fake: FakeTransportCall, expected: CallModel): string[] {
  const checks: string[] = [];
  const fields: Array<[string, unknown, unknown]> = [
    ['muted', expected.muted, fake.muted],
    ['accepted', expected.accepted, fake.accepted],
    ['rejected', expected.rejected, fake.rejected],
    ['disconnected', expected.disconnected, fake.disconnected],
    ['ignored', expected.ignored, fake.ignored],
    ['digits', JSON.stringify(expected.digits), JSON.stringify(fake.digits)],
    ['messages', expected.messages, fake.messages.length],
  ];
  for (const [label, wanted, got] of fields) {
    if (wanted !== got) {
      checks.push(`${label}: expected ${String(wanted)}, got ${String(got)}`);
    }
  }

  return checks;
}

const APPLY: { [K in Action['kind']]: (rig: FakeRig, action: Extract<Action, { kind: K }>) => Promise<unknown> | null } = {
  register(rig, action) {
    rig.transport.registerError = action.fail ? voiceMLError(action.code) : undefined;

    return rig.device.register();
  },

  unregister(rig, action) {
    rig.transport.unregisterError = action.fail ? voiceMLError(action.code) : undefined;

    return rig.device.unregister();
  },

  connect(rig) {
    const raw = rig.device.connect({ params: { To: TO } });

    return raw.then((call) => {
      rig.unbound.push({ call, fake: rig.transport.calls.at(-1)! });

      return call;
    });
  },

  updateToken(rig, action) {
    if (action.bad) {
      rig.device.updateToken(123 as never);

      return null;
    }
    const target = action.token === 'A' ? TOKEN_A : TOKEN_B;
    rig.transport.tokenUpdateError = action.unreadable ? new Error('cannot be read') : undefined;
    try {
      rig.device.updateToken(target);
    } finally {
      rig.transport.tokenUpdateError = undefined;
    }

    return null;
  },

  updateOptions(rig, action) {
    rig.device.updateOptions({ allowIncomingWhileBusy: action.allowBusy });

    return null;
  },

  destroy(rig) {
    rig.device.destroy();

    return null;
  },

  drop(rig) {
    rig.transport.goOffline();

    return null;
  },

  refuse(rig, action) {
    rig.transport.refuse(action.code);

    return null;
  },

  incoming(rig, action) {
    const params = action.callSid ? { CallSid: INCOMING_SID } : {};
    rig.transport.deliver(params);

    return null;
  },

  accept(rig, action) {
    const record = recordOf(rig, action.call);
    record.fake.acceptError = action.fail ? voiceMLError(action.code) : undefined;
    record.call.accept();

    return null;
  },

  reject(rig, action) {
    recordOf(rig, action.call).call.reject();

    return null;
  },

  rejectBad(rig, action) {
    recordOf(rig, action.call).call.reject({ statusCode: 599 } as never);

    return null;
  },

  ignore(rig, action) {
    recordOf(rig, action.call).call.ignore();

    return null;
  },

  disconnect(rig, action) {
    recordOf(rig, action.call).call.disconnect();

    return null;
  },

  mute(rig, action) {
    recordOf(rig, action.call).call.mute(action.muted);

    return null;
  },

  ring(rig, action) {
    recordOf(rig, action.call).fake.ring(action.earlyMedia);

    return null;
  },

  answer(rig, action) {
    recordOf(rig, action.call).fake.answer();

    return null;
  },

  hangup(rig, action) {
    recordOf(rig, action.call).fake.hangUp();

    return null;
  },

  hangupError(rig, action) {
    recordOf(rig, action.call).fake.hangUp(voiceMLError(action.code), action.mediaFailure);

    return null;
  },

  cancel(rig, action) {
    recordOf(rig, action.call).fake.cancel();

    return null;
  },

  mediaLost(rig, action) {
    recordOf(rig, action.call).fake.emit('reconnecting', voiceMLError(action.code));

    return null;
  },

  recovered(rig, action) {
    recordOf(rig, action.call).fake.emit('reconnected');

    return null;
  },

  digits(rig, action) {
    const record = recordOf(rig, action.call);
    record.fake.sendError = action.fail ? voiceMLError(action.code) : undefined;
    record.call.sendDigits(action.text);

    return null;
  },

  digitsBad(rig, action) {
    recordOf(rig, action.call).call.sendDigits('x');

    return null;
  },

  sendMessage(rig, action) {
    const record = recordOf(rig, action.call);
    record.fake.sendError = action.fail ? voiceMLError(action.code) : undefined;
    record.call.sendMessage({ content: 'hello', messageType: 'text' });

    return null;
  },

  fail(rig, action) {
    recordOf(rig, action.call).fake.fail(action.code);

    return null;
  },
};

function apply(rig: FakeRig, action: Action): Promise<unknown> | null {
  const handler = APPLY[action.kind] as (rig: FakeRig, action: Action) => Promise<unknown> | null;

  return handler(rig, action);
}

const driver: Driver<FakeRig> = {
  make(allowBusy) {
    const transport = new FakeTransport();
    const device = new Device(TOKEN_A, { transport, allowIncomingWhileBusy: allowBusy });
    const deviceEvents: string[] = [];
    const unbound: FakeRig['unbound'] = [];

    device.on('registering', () => deviceEvents.push('registering'));
    device.on('registered', () => deviceEvents.push('registered'));
    device.on('unregistered', () => deviceEvents.push('unregistered'));
    device.on('destroyed', () => deviceEvents.push('destroyed'));
    device.on('tokenWillExpire', () => deviceEvents.push('tokenWillExpire'));
    device.on('incoming', (call) => {
      deviceEvents.push('incoming');
      unbound.push({ call, fake: transport.calls.at(-1)! });
    });
    device.on('error', (error) => deviceEvents.push(`error:${error.code}`));

    return { device, transport, deviceEvents, unbound, records: new Map() };
  },

  tokenOf(id: TokenId): string {
    return id === 'A' ? TOKEN_A : TOKEN_B;
  },

  flush: async () => {
    await flushMicrotasks();
  },

  deviceEvents: (rig) => rig.deviceEvents,

  callEvents: (rig, id) => rig.records.get(id)?.events ?? [],

  callFor: (rig, id) => rig.records.get(id)?.call,

  trackCall(rig, call, id) {
    const position = rig.unbound.findIndex((item) => item.call === call);
    if (position < 0) {
      throw new Error(`the SDK exposed a call the lane did not create (model id ${id})`);
    }
    const entry = rig.unbound[position];
    rig.unbound.splice(position, 1);
    const events: string[] = [];
    recordCallEvents(call, events);
    rig.records.set(id, { call, fake: entry.fake, events });
  },

  state: (rig) => rig.device.state,
  busy: (rig) => rig.device.isBusy,
  token: (rig) => rig.device.token,
  calls: (rig) => rig.device.calls,

  assertExtras(rig, model) {
    for (const expected of model.calls) {
      const record = rig.records.get(expected.id);
      if (!record) {
        throw new Error(`no record for call ${expected.id}`);
      }
      const checks = mismatches(record.fake, expected);
      if (checks.length > 0) {
        throw new Error(`call ${expected.id}: ${checks.join('; ')}`);
      }
    }
  },

  dispose(rig) {
    rig.device.destroy();
  },
};

function instructionsOf(actions: Action[]): Instruction<FakeRig>[] {
  return actions.map((action) => ({
    label: `${action.kind} ${JSON.stringify(action)}`,
    apply: (rig) => apply(rig, action),
    predict: (model) => [step(model, action)],
  }));
}

/** Runs `count` sequences from one seed, each a fresh rig. */
async function runOne(seed: number, count: number, allowBusy: boolean): Promise<void> {
  const rng: Rng = mulberry32(seed);
  for (let n = 0; n < count; n += 1) {
    await runSequence(driver, rng, allowBusy, (length, allow) =>
      instructionsOf(generateSequence(rng, length, allow)),
    );
  }
}

describe('the model against the SDK over the network-free transport', () => {
  it('matches for seed 0x9e3779b9', async () => {
    await runOne(0x9e3779b9, 120, false);
  });

  it('matches for seed 0x12345678', async () => {
    await runOne(0x12345678, 120, false);
  });

  it('matches with allowIncomingWhileBusy for seed 0xdeadbeef', async () => {
    await runOne(0xdeadbeef, 120, true);
  });

  it('still matches a deliberately long sequence (seed 0x55aa55aa)', async () => {
    const rng: Rng = mulberry32(0x55aa55aa);
    await runSequence(driver, rng, false, () => instructionsOf(generateSequence(rng, 60, false)));
  });
});
