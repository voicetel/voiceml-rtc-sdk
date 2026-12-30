// Turns the two reports of the SDK into rows of [label, text] for a table.
// Addresses of ICE candidates are left out, so the table can be shared.

import { describeMicrophoneTest, describeOutputTest, describePermission, describeWarning } from './describe.js';

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// A stage without an end was started and not finished; one that the browser
// never reported is missing from the report.
function stage(timing) {
  if (!timing) return 'not reported';
  return timing.duration === undefined ? 'started, not finished' : `${timing.duration} ms`;
}

const span = ({ average, min, max }, digits, unit = '') =>
  `${average.toFixed(digits)}${unit} (lowest ${min.toFixed(digits)}, highest ${max.toFixed(digits)})`;

const candidate = ({ candidateType, protocol }) => `${candidateType ?? 'unknown'}/${protocol ?? 'unknown'}`;

function relay(isTurnRequired) {
  if (isTurnRequired === undefined) return 'unknown, no connection was selected';
  return isTurnRequired ? 'yes, the call went through a TURN relay' : 'no, the call connected without one';
}

/** The rows of a PreflightReport. */
export function preflightRows(report) {
  const { networkTiming, stats, totals, selectedIceCandidatePairStats: pair } = report;
  const rows = [
    ['Call SID', report.callSid ?? 'none, the call was not answered'],
    ['Call quality', report.callQuality ?? 'not measured'],
    ['Test duration', seconds(report.testTiming.duration)],
    ['Signaling', stage(networkTiming.signaling)],
    ['ICE', stage(networkTiming.ice)],
    ['DTLS', stage(networkTiming.dtls)],
    ['Peer connection', stage(networkTiming.peerConnection)],
    ['ICE candidates', String(report.iceCandidateStats.length)],
    ['Connected through', pair ? `${candidate(pair.localCandidate)} to ${candidate(pair.remoteCandidate)}` : 'none selected'],
    ['Relay needed', relay(report.isTurnRequired)],
    ['Samples', String(report.samples.length)],
  ];
  if (stats) {
    rows.push(
      ['Score (MOS)', span(stats.mos, 2)],
      ['Jitter', span(stats.jitter, 1, ' ms')],
      ['Round trip', span(stats.rtt, 0, ' ms')],
    );
  }
  if (totals) {
    rows.push(
      ['Packets', `${totals.packetsSent} sent, ${totals.packetsReceived} received, ${totals.packetsLost} lost`],
      ['Bytes', `${totals.bytesSent} sent, ${totals.bytesReceived} received`],
    );
  }
  rows.push(['Warnings', report.warnings.length === 0 ? 'none' : report.warnings.map(describeWarning).join(', ')]);
  return rows;
}

const labels = (devices) => (devices.length === 0 ? 'none listed' : devices.map(({ label }) => label).join(', '));

/** The rows of an AudioDiagnosticsReport. */
export function diagnosticsRows(report) {
  const { capabilities, devices } = report;
  const rows = [
    ['Made at', new Date(report.timestamp).toLocaleString()],
    ['Microphone permission', describePermission(report.permission)],
    ['Microphones', labels(devices.microphones)],
    ['Selected microphone', devices.selectedInput?.label ?? 'browser default'],
    ['Speakers', labels(devices.speakers)],
    ['Selected speakers', devices.selectedSpeakers.length === 0 ? 'browser default' : labels(devices.selectedSpeakers)],
    ['Call muted', report.muted ? 'yes' : 'no'],
  ];
  // The tests are in the report only when they were asked for.
  if (report.inputTest) rows.push(['Microphone test', describeMicrophoneTest(report.inputTest)]);
  if (report.outputTest) rows.push(['Speaker test', describeOutputTest(report.outputTest)]);
  for (const [name, state] of Object.entries(capabilities)) rows.push([name, state]);
  return rows;
}
