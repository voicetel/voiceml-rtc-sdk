// Which controls can be used now, and why the others cannot. Nothing here
// touches the page or the device: it reads a plain description of them, so it
// can be tested without either.

/**
 * @typedef {{ status: string, onHold: boolean }} CallView
 * @typedef {object} View
 * @property {import('@voicetel.com/voiceml-rtc').DeviceCallCapabilities} capabilities `device.capabilities`
 * @property {boolean} busy Whether a control is still waiting for its answer.
 * @property {CallView[]} calls Every call of the device.
 * @property {boolean} consulting Whether a consultation has not been cancelled yet.
 * @typedef {{ enabled: boolean, supported: boolean, reason: string }} Control
 */

/**
 * The first thing in the way decides: the capability, then an action still
 * under way, then the state of the calls.
 *
 * @param {View} view
 * @param {import('@voicetel.com/voiceml-rtc').CallControlName | undefined} name
 * @param {[boolean, string][]} obstacles
 * @returns {Control}
 */
function control(view, name, obstacles) {
  const capability = name ? view.capabilities[name] : { supported: true };
  if (!capability.supported) {
    return { enabled: false, supported: false, reason: capability.reason ?? 'This device does not support it.' };
  }
  const obstacle = [[view.busy, 'Waiting for the last action.'], ...obstacles].find(([inTheWay]) => inTheWay);
  return { enabled: !obstacle, supported: true, reason: obstacle ? obstacle[1] : '' };
}

const isWaiting = (call) => call.status === 'pending';
const isOpen = (call) => call.status === 'open';
// The device refuses a second call until the one being set up has opened.
const isSettingUp = (call) => call.status === 'connecting' || call.status === 'ringing';
const SETTING_UP = 'Another call is still being set up.';

/** The controls that belong to the device and not to one call. */
export function deviceControls(view) {
  const onCall = view.calls.some((call) => !isWaiting(call));
  const settingUp = view.calls.some(isSettingUp);
  return {
    // connect() stops a waiting call from ringing here, so that one goes first.
    call: control(view, undefined, [
      [onCall, 'A call is in progress: add a second one instead.'],
      [view.calls.some(isWaiting), 'Answer or decline the waiting call first.'],
    ]),
    addCall: control(view, 'multiCall', [
      [settingUp, SETTING_UP],
      [!onCall, 'There is no call to add to.'],
    ]),
    cancelConsult: control(view, 'cancelConsult', [[!view.consulting, 'There is no consultation.']]),
    completeTransfer: control(view, 'completeTransfer', [[!view.consulting, 'There is no consultation.']]),
    threeWay: control(view, 'threeWay', [[view.calls.filter(isOpen).length < 2, 'It takes two open calls.']]),
  };
}

/** The controls of one call that is set up or being set up. */
export function callControls(view, call) {
  const notOpen = [!isOpen(call), 'The call is not open.'];
  const othersActive = view.calls.some((other) => other !== call && !isWaiting(other) && !other.onHold);
  return {
    // Resuming a call beside an active one would leave both off hold.
    hold: control(view, 'hold', [
      notOpen,
      [call.onHold && othersActive, 'Another call is active: swap to this one instead.'],
    ]),
    swap: control(view, 'swap', [
      notOpen,
      [!call.onHold && !othersActive, 'This is the active call.'],
    ]),
    consult: control(view, 'consult', [
      notOpen,
      [view.consulting, 'A consultation is in progress.'],
      [view.calls.some(isSettingUp), SETTING_UP],
    ]),
  };
}

/**
 * Answering a waiting call. With no other call it is a plain accept; beside
 * others, held ones included, only answerWaiting() keeps them.
 */
export function answerControl(view) {
  const beside = view.calls.some((call) => !isWaiting(call));
  return control(view, beside ? 'callWaiting' : undefined, [[view.calls.some(isSettingUp), SETTING_UP]]);
}
