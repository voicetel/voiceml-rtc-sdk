// Puts the results of the SDK's checks into sentences. Nothing here touches
// the page or the SDK, so it is tested with plain objects.

/** The code of a preflight test ended with stop(): ErrorCode.CallCancelled. */
const CALL_CANCELLED = 31008;

/**
 * The message of a VoiceMLError starts with its name and code and says what
 * is known of this failure; its `description` is the same for every failure
 * with that code.
 */
export const describeError = (error) => String(error?.message ?? error);

const because = (error) => (error ? ` (${describeError(error)})` : '');

/** checkMicrophonePermission(): the state, or that the browser does not tell. */
export function describePermission({ status, state, recovery }) {
  const known = status === 'supported' ? `Permission: ${state}.` : 'Permission: unsupported, the browser does not report it.';
  return `${known} ${recovery.message}`;
}

/** requestMicrophonePermission(): granted, denied, failed or unsupported. */
export function describePermissionRequest({ status, recovery, error }) {
  return `Request ${status}: ${recovery.message}${because(error)}`;
}

/** testMicrophone(): completed, failed or unsupported. */
export function describeMicrophoneTest({ status, levels, detected, recovery, error }) {
  if (status !== 'completed') return `Microphone test ${status}: ${recovery.message}${because(error)}`;
  const heard = detected ? 'sound was detected' : 'no sound was detected; check that the microphone is not muted, and speak during the test';
  return `Microphone test completed: ${heard} (average ${levels.average.toFixed(2)}, peak ${levels.peak.toFixed(2)}).`;
}

/** testOutput(): completed, failed or unsupported. */
export function describeOutputTest({ status, device, outputSelection, error }) {
  const output = device === 'selected' ? 'the selected speaker' : 'the default output';
  if (status === 'completed') return `Test tone played on ${output}. Only you can tell whether it was heard.`;
  if (status === 'failed') return `Test tone failed on ${output}${because(error)}`;
  return device === 'selected' && outputSelection === 'unsupported'
    ? 'Test tone unsupported: this browser cannot play on a chosen speaker.'
    : 'Test tone unsupported: this browser cannot play it.';
}

/** The `failed` event of a preflight test. */
export function describePreflightFailure(error) {
  if (error?.code === CALL_CANCELLED) return 'Test stopped. Only a test that completes has a report.';
  return `Test failed: ${describeError(error)}`;
}

/** The `completed` event: a call that nobody answered completes too, with an empty report. */
export function describePreflightReport(report) {
  if (!report.callSid) return 'Test completed, but the test call was not answered, so nothing was measured. Check the TwiML application of the token.';
  if (!report.callQuality) return 'Test completed, but the call ended before its quality could be measured.';
  return `Test completed: call quality is ${report.callQuality}.`;
}

const measured = (value, digits, unit = '') => (typeof value === 'number' ? `${value.toFixed(digits)}${unit}` : 'not measured');

/** One `sample` event; the browser may not have every measure yet. */
export function describeSample(count, { mos, jitter, rtt, totals }) {
  return `Sample ${count}: score ${measured(mos, 2)}, jitter ${measured(jitter, 1, ' ms')}, round trip ${measured(rtt, 0, ' ms')}, packets lost ${totals.packetsLost}`;
}

/** One `warning` event, or one entry of the report's warnings. */
export function describeWarning({ name, rtcWarning }) {
  return rtcWarning ? `${name} (${rtcWarning.threshold.name} ${rtcWarning.threshold.value})` : name;
}
