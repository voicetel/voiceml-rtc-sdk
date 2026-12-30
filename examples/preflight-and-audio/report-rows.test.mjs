import assert from 'node:assert/strict';
import test from 'node:test';

import { diagnosticsRows, preflightRows } from './report-rows.js';

const empty = {
  callSid: undefined,
  iceCandidateStats: [],
  networkTiming: { signaling: { start: 5 } },
  samples: [],
  testTiming: { start: 0, end: 1500, duration: 1500 },
  totals: undefined,
  warnings: [],
};

test('an empty preflight report has words for what is missing', () => {
  const rows = Object.fromEntries(preflightRows(empty));
  assert.match(rows['Call SID'], /not answered/);
  assert.equal(rows['Call quality'], 'not measured');
  assert.equal(rows['Test duration'], '1.5 s');
  assert.equal(rows.Signaling, 'started, not finished');
  assert.equal(rows.ICE, 'not reported');
  assert.match(rows['Relay needed'], /unknown/);
  assert.equal(rows.Warnings, 'none');
  assert.ok(!('Packets' in rows));
});

test('a full preflight report shows the measures and no address', () => {
  const span = { average: 4.3456, min: 4, max: 4.5 };
  const local = { candidateType: 'relay', protocol: 'udp', address: '192.0.2.1' };
  const remote = { candidateType: 'host', protocol: 'udp', address: '192.0.2.2' };
  const rows = Object.fromEntries(preflightRows({
    ...empty,
    callSid: 'CA1',
    callQuality: 'excellent',
    iceCandidateStats: [local, remote],
    isTurnRequired: true,
    networkTiming: { ice: { start: 1, end: 41, duration: 40 } },
    samples: [{}, {}],
    selectedIceCandidatePairStats: { localCandidate: local, remoteCandidate: remote },
    stats: { mos: span, jitter: span, rtt: span },
    totals: { packetsSent: 10, packetsReceived: 9, packetsLost: 1, bytesSent: 100, bytesReceived: 90 },
    warnings: [{ name: 'high-jitter', rtcWarning: { threshold: { name: 'max', value: 30 } } }],
  }));
  assert.equal(rows.ICE, '40 ms');
  assert.equal(rows['Connected through'], 'relay/udp to host/udp');
  assert.match(rows['Relay needed'], /^yes/);
  assert.equal(rows['Score (MOS)'], '4.35 (lowest 4.00, highest 4.50)');
  assert.equal(rows.Packets, '10 sent, 9 received, 1 lost');
  assert.equal(rows.Warnings, 'high-jitter (max 30)');
  assert.ok(!JSON.stringify(rows).includes('192.0.2.'));
});

test('a diagnostics report lists every capability, and the tests only when they ran', () => {
  const report = {
    timestamp: 0,
    capabilities: { getUserMedia: 'supported', outputSelection: 'unsupported' },
    permission: { status: 'supported', state: 'denied', recovery: { message: 'Blocked.', steps: [] } },
    devices: { microphones: [], speakers: [{ label: 'Headset' }], selectedInput: null, selectedSpeakers: [], labelsAvailable: true },
    muted: false,
  };
  const rows = Object.fromEntries(diagnosticsRows(report));
  assert.match(rows['Microphone permission'], /denied\. Blocked\./);
  assert.equal(rows.Microphones, 'none listed');
  assert.equal(rows.Speakers, 'Headset');
  assert.equal(rows['Selected microphone'], 'browser default');
  assert.equal(rows.outputSelection, 'unsupported');
  assert.ok(!('Microphone test' in rows));

  const tested = Object.fromEntries(diagnosticsRows({
    ...report,
    outputTest: { status: 'completed', device: 'default', outputSelection: 'unsupported' },
  }));
  assert.match(tested['Speaker test'], /default output/);
});
