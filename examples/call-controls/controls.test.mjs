import assert from 'node:assert/strict';
import test from 'node:test';

import { answerControl, callControls, deviceControls } from './controls.js';

const NAMES = ['hold', 'multiCall', 'callWaiting', 'swap', 'consult', 'cancelConsult'];

function view({ calls = [], busy = false, consulting = false, without = [] } = {}) {
  const capabilities = {
    completeTransfer: { supported: false, reason: 'No transfer.' },
    threeWay: { supported: false, reason: 'No bridge.' },
  };
  for (const name of NAMES) {
    capabilities[name] = without.includes(name) ? { supported: false, reason: `No ${name}.` } : { supported: true };
  }
  return { calls, busy, consulting, capabilities };
}

const active = () => ({ status: 'open', onHold: false });
const held = () => ({ status: 'open', onHold: true });
const waiting = () => ({ status: 'pending', onHold: false });
const ringing = () => ({ status: 'ringing', onHold: false });

test('with no call, only a first call can be placed', () => {
  const controls = deviceControls(view());
  assert.equal(controls.call.enabled, true);
  assert.equal(controls.addCall.enabled, false);
  assert.equal(controls.cancelConsult.enabled, false);
});

test('a first call would silence a waiting one, so it is not offered', () => {
  assert.match(deviceControls(view({ calls: [waiting()] })).call.reason, /waiting call first/);
});

test('beside a call, held or not, a second one is added', () => {
  for (const call of [active(), held()]) {
    const controls = deviceControls(view({ calls: [call] }));
    assert.equal(controls.call.enabled, false);
    assert.equal(controls.addCall.enabled, true);
  }
});

test('nothing is added, consulted or answered while a call is being set up', () => {
  const first = held();
  const v = view({ calls: [first, ringing(), waiting()] });
  assert.match(deviceControls(v).addCall.reason, /being set up/);
  assert.match(callControls(v, first).consult.reason, /being set up/);
  assert.match(answerControl(v).reason, /being set up/);
});

test('an unsupported control says so with its reason, whatever the calls are', () => {
  const call = active();
  const v = view({ calls: [call, held()], consulting: true, without: ['hold', 'swap', 'multiCall'] });
  const { completeTransfer, threeWay, addCall } = deviceControls(v);
  assert.deepEqual(completeTransfer, { enabled: false, supported: false, reason: 'No transfer.' });
  assert.deepEqual(threeWay, { enabled: false, supported: false, reason: 'No bridge.' });
  assert.equal(addCall.reason, 'No multiCall.');
  assert.equal(callControls(v, call).hold.reason, 'No hold.');
  assert.equal(callControls(v, call).swap.reason, 'No swap.');
});

test('a held call is resumed alone, and swapped to beside an active one', () => {
  const only = held();
  assert.equal(callControls(view({ calls: [only] }), only).hold.enabled, true);

  const first = held();
  const v = view({ calls: [first, active()] });
  assert.equal(callControls(v, first).hold.enabled, false);
  assert.equal(callControls(v, first).swap.enabled, true);
});

test('a waiting call does not count as an active one', () => {
  const call = held();
  assert.equal(callControls(view({ calls: [call, waiting()] }), call).hold.enabled, true);
});

test('the only active call has nothing to swap with', () => {
  const call = active();
  assert.equal(callControls(view({ calls: [call, held()] }), call).swap.enabled, false);
});

test('one consultation at a time', () => {
  const call = active();
  const v = view({ calls: [held(), call], consulting: true });
  assert.equal(callControls(v, call).consult.enabled, false);
  assert.equal(deviceControls(v).cancelConsult.enabled, true);
});

test('a waiting call needs call waiting only when there are other calls', () => {
  assert.equal(answerControl(view({ calls: [waiting()], without: ['callWaiting'] })).enabled, true);
  assert.equal(answerControl(view({ calls: [held(), waiting()], without: ['callWaiting'] })).supported, false);
  assert.equal(answerControl(view({ calls: [held(), waiting()] })).enabled, true);
});

test('an action under way holds the others back', () => {
  const call = active();
  const v = view({ calls: [call], busy: true });
  assert.match(callControls(v, call).hold.reason, /last action/);
  assert.equal(deviceControls(v).addCall.enabled, false);
});
