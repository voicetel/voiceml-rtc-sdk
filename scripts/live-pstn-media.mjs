#!/usr/bin/env node
// Manual live WSS media check. No network access happens unless VOICEML_LIVE=1.
//
// Required environment:
//   VOICEML_LIVE=1
//   VOICEML_ACCOUNT_SID, VOICEML_API_KEY  (REST credential for the scratch account)
//   VOICEML_DID                          (real dedicated test DID)
//   VOICEML_PUBLIC_URL                   (tunnel to the loopback server below)
//   VOICEML_STATE_FILE                   (recovery state, written mode 0600)
// Optional:
//   VOICEML_NODE=east-1| east-2|west-1 (default east-1)
//   VOICEML_RESULTS                      (sanitized result JSON, mode 0600)
//   VOICEML_PORT                         (loopback port, default 8090)
//   VOICEML_RECOVER=1                    (only restore/delete from VOICEML_STATE_FILE)
//
// Start a tunnel to 127.0.0.1:VOICEML_PORT before running. The script creates a
// short-lived signing key and Application, temporarily points the DID at a tone,
// and restores/deletes everything in finally. Access tokens and signing secrets
// are never logged. Recovery state is mode 0600 and can contain resource URLs.

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import { createAccessToken } from '../examples/token-server/token.mjs';

if (process.env.VOICEML_LIVE !== '1') {
  throw new Error('Set VOICEML_LIVE=1 only when the scratch account, DID and tunnel are ready');
}

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const accountSid = required('VOICEML_ACCOUNT_SID');
const apiKey = required('VOICEML_API_KEY');
const did = required('VOICEML_DID');
const publicUrl = required('VOICEML_PUBLIC_URL').replace(/\/$/, '');
const stateFile = required('VOICEML_STATE_FILE');
const resultsFile = process.env.VOICEML_RESULTS;
const node = process.env.VOICEML_NODE || 'east-1';
const port = Number(process.env.VOICEML_PORT || 8090);
const host = `${node}.us.voiceml.voicetel.com`;
const base = `https://${host}/2010-04-01/Accounts/${accountSid}`;
const numberPath = `/IncomingPhoneNumbers/${encodeURIComponent(did)}.json`;
const alias = `${accountSid.toLowerCase()}.vml.voice.tel`;
const suffix = randomBytes(4).toString('hex');
const run = `live-${Date.now().toString(36)}-${suffix}`;
const identity = `live${Date.now().toString(36)}${suffix}`;
const callWindowStart = new Date(Date.now() - 5000).toISOString();
let selectedCallSid;
let signingSecret = '';
const scrub = (value) => {
  let text = String(value)
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, '<jwt>')
    .replace(/\b[A-Z]{2}[0-9a-f]{32}\b/g, '<sid>')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1<credentials>@')
    .split(accountSid).join('<account>')
    .split(apiKey).join('<rest-key>')
    .split(did).join('<did>')
    .split(encodeURIComponent(did)).join('<did>')
    .split(publicUrl).join('<tunnel>');
  if (signingSecret) text = text.split(signingSecret).join('<signing-secret>');
  return text;
};

const reportError = (error) => {
  console.error(scrub(error?.stack ?? error));
  process.exitCode = 1;
};
process.on('uncaughtException', reportError);
process.on('unhandledRejection', reportError);

const recovering = process.env.VOICEML_RECOVER === '1';
const state = {
  keySid: undefined,
  appSid: undefined,
  number: undefined,
  recording: undefined,
  run,
  keyIntent: false,
  appIntent: false,
  recordingIntent: false,
  recordingRejected: false,
  recordingBaselineReady: false,
  recordingBase: [],
  callWindowStart,
  selectedCallSid,
};

if (recovering) {
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  for (const field of [
    'keySid', 'appSid', 'number', 'recording', 'run', 'keyIntent', 'appIntent',
    'recordingIntent', 'recordingRejected', 'recordingBaselineReady', 'recordingBase',
    'callWindowStart', 'selectedCallSid', 'callTarget',
  ]) {
    if (Object.prototype.hasOwnProperty.call(saved, field)) state[field] = saved[field];
  }
} else {
  for (const path of [stateFile, resultsFile].filter(Boolean)) {
    try {
      await access(path);
      throw new Error(`refusing to overwrite existing file: ${path}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

const saveState = async () => {
  const temporary = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, stateFile);
};

const responseBuffer = async (response) => {
  const buffer = Buffer.from(await response.arrayBuffer());
  const encoding = (response.headers.get('content-encoding') || '').toLowerCase();
  if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return gunzipSync(buffer);
  if (encoding.includes('br')) {
    try {
      return brotliDecompressSync(buffer);
    } catch {
      return buffer;
    }
  }
  if (encoding.includes('gzip')) {
    try {
      return gunzipSync(buffer);
    } catch {
      return buffer;
    }
  }
  if (encoding.includes('deflate')) {
    try {
      return inflateSync(buffer);
    } catch {
      return buffer;
    }
  }
  return buffer;
};

const responseText = (buffer) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return buffer.toString('hex').slice(0, 500);
  }
};

const api = async (method, path, form) => {
  const headers = {
    Authorization: `Basic ${Buffer.from(`${accountSid}:${apiKey}`).toString('base64')}`,
    Accept: 'application/json',
  };
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';

  const url = new URL(/^https?:\/\//.test(path) ? path : `${base}${path}`);
  if (form && (method === 'GET' || method === 'DELETE')) {
    for (const [key, value] of Object.entries(form)) url.searchParams.append(key, value);
  }

  const response = await fetch(url, {
    method,
    headers,
    body: form && method !== 'GET' && method !== 'DELETE' ? new URLSearchParams(form) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = responseText(await responseBuffer(response));
  let body = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 500) };
    }
  }
  if (!response.ok) {
    const detail = body.code || body.message ? `: ${body.code || ''} ${body.message || ''}`.trim() : '';
    throw new Error(`${method} ${path}: HTTP ${response.status}${detail}`);
  }
  if (body && typeof body === 'object') {
    Object.defineProperty(body, '__status', { value: response.status, enumerable: false });
  }
  return body;
};

const deleteResource = async (path) => {
  try {
    await api('DELETE', path);
  } catch (error) {
    if (!error.message.includes('HTTP 404')) throw error;
  }
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const terminalCallStates = new Set(['completed', 'failed', 'busy', 'no-answer', 'canceled']);

const callsToDid = async (activeOnly = false) => {
  let path = '/Calls.json';
  let form = { To: did, PageSize: '100' };
  if (!activeOnly) form['StartTime>'] = state.callWindowStart || callWindowStart;
  const calls = [];

  while (path) {
    const page = await api('GET', path, form);
    calls.push(...(page.calls || []));
    path = page.next_page_uri ? new URL(page.next_page_uri, base).toString() : null;
    form = undefined;
  }
  return calls;
};

const listAll = async (path, collection, form) => {
  let next = path;
  let params = form || { PageSize: '100' };
  const rows = [];
  while (next) {
    const page = await api('GET', next, params);
    rows.push(...(page[collection] || []));
    next = page.next_page_uri ? new URL(page.next_page_uri, base).toString() : null;
    params = undefined;
  }
  return rows;
};

const assertDidIdle = async () => {
  const active = (await callsToDid(true)).filter((call) => !terminalCallStates.has(call.status));
  if (active.length) throw new Error('DID has active calls; exclusive use is required');
};

const waitForDidTerminal = async (requireCall = false) => {
  const callSid = state.selectedCallSid || selectedCallSid;
  if (requireCall && callSid) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const call = await api('GET', `/Calls/${callSid}.json`);
      if (terminalCallStates.has(call.status)) return;
      await delay(500);
    }
    throw new Error('timed out waiting for the recorded call leg to reach a terminal state');
  }

  let sawCall = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const calls = await callsToDid();
    if (calls.length) sawCall = true;
    if (sawCall && calls.every((call) => terminalCallStates.has(call.status))) return;
    if (!requireCall && calls.length === 0) return;
    await delay(500);
  }
  throw new Error('timed out waiting for DID calls to reach a terminal state');
};

const apiAudio = async (path) => {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(`${base}${path}`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${apiKey}`).toString('base64')}`,
        Accept: 'audio/x-wav',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return responseBuffer(response);
    lastError = new Error(`GET ${path}: HTTP ${response.status}`);
    if (response.status !== 400 && response.status < 500) throw lastError;
    await delay(500 * (attempt + 1));
  }
  throw lastError;
};

const rejectRecording = async (message) => {
  state.recordingRejected = true;
  state.recording = undefined;
  await saveState();
  return new Error(message);
};

const startUpstreamRecording = async () => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const leg = (await callsToDid()).find((call) => call.status === 'in-progress' && call.direction === 'inbound');
    if (leg) {
      if (!leg.sid) throw new Error('active call response omitted sid');
      selectedCallSid = leg.sid;
      state.selectedCallSid = leg.sid;
      state.recordingBase = (await listAll(`/Calls/${leg.sid}/Recordings.json`, 'recordings')).map((row) => row.sid);
      state.recordingBaselineReady = true;
      state.recordingIntent = true;
      await saveState();
      const recording = await api('POST', `/Calls/${leg.sid}/Recordings.json`, {
        RecordingTrack: 'inbound',
        RecordingChannels: 'mono',
        RecordingMaxDuration: '60',
      });
      if (recording.__status !== 201) {
        throw await rejectRecording(`recording create returned HTTP ${recording.__status}, expected 201; leaving any existing recording untouched`);
      }
      if (!recording.sid) {
        throw await rejectRecording(`recording create returned no sid (HTTP ${recording.__status}; fields: ${Object.keys(recording).join(', ')}; message: ${recording.message || ''})`);
      }
      if (state.recordingBase.includes(recording.sid)) {
        throw await rejectRecording('recording create returned a pre-existing SID; leaving it untouched');
      }
      if (recording.track !== 'inbound') {
        throw await rejectRecording(`recording create returned track ${recording.track || '<absent>'}, expected inbound`);
      }
      state.recording = { callSid: leg.sid, sid: recording.sid };
      await saveState();
      return state.recording;
    }
    await delay(500);
  }
  throw new Error('no active inbound DID leg to record');
};

const deleteRecording = async () => {
  if (!state.recording) return;
  const { callSid, sid } = state.recording;
  let terminal = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    let metadata;
    try {
      metadata = await api('GET', `/Calls/${callSid}/Recordings/${sid}.json`);
    } catch (error) {
      if (error.message.includes('HTTP 404')) {
        state.recording = undefined;
        await saveState();
        return;
      }
      throw error;
    }
    if (metadata.status === 'completed' || metadata.status === 'stopped' ||
      (metadata.duration !== null && metadata.duration !== undefined && Number(metadata.duration) >= 0)) {
      terminal = true;
      break;
    }
    await delay(500);
  }
  if (!terminal) throw new Error('recording did not reach a terminal state');

  try {
    await api('POST', `/Calls/${callSid}/Recordings/${sid}.json`, { Status: 'stopped' });
  } catch {
    // The call may already have ended the recording; deletion is still required.
  }
  await deleteResource(`/Recordings/${sid}.json`);
  state.recording = undefined;
  await saveState();
};

const reconcileRecording = async () => {
  if (state.recordingRejected) {
    throw new Error('recording create was rejected; reconciliation aborted to preserve recordings for review');
  }
  if ((state.recording || state.recordingIntent) && !state.recordingBaselineReady) {
    throw new Error('recording baseline is unknown; refusing to stop or delete recordings');
  }
  if (state.recording) await deleteRecording();
  if (!state.recordingIntent) return;

  const baseline = new Set(state.recordingBase || []);
  const callSid = state.selectedCallSid || selectedCallSid;
  if (callSid) {
    const rows = await listAll(`/Calls/${callSid}/Recordings.json`, 'recordings');
    for (const row of rows) {
      if (!baseline.has(row.sid)) await deleteResource(`/Recordings/${row.sid}.json`);
    }
  }
  state.recordingIntent = false;
  state.recordingRejected = false;
  state.recordingBaselineReady = false;
  state.recordingBase = [];
  await saveState();
};

const reconcileNamed = async (kind) => {
  const config = kind === 'key'
    ? { sid: 'keySid', intent: 'keyIntent', list: '/Keys.json', collection: 'keys', deleteBase: '/Keys' }
    : { sid: 'appSid', intent: 'appIntent', list: '/Applications.json', collection: 'applications', deleteBase: '/Applications' };

  if (state[config.sid]) {
    await deleteResource(`${config.deleteBase}/${state[config.sid]}.json`);
    state[config.sid] = undefined;
  }
  if (state[config.intent]) {
    const rows = await listAll(config.list, config.collection);
    for (const row of rows) {
      if (row.friendly_name === state.run) await deleteResource(`${config.deleteBase}/${row.sid}.json`);
    }
    state[config.intent] = false;
  }
  await saveState();
};

const wavSamples = (wav) => {
  let channels;
  let rate;
  let bits;
  let data;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = wav.readUInt16LE(offset + 10);
      rate = wav.readUInt32LE(offset + 12);
      bits = wav.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      data = { offset: offset + 8, size };
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!channels || !rate || !bits || !data) throw new Error('invalid WAV chunks');
  if (channels !== 1 || bits !== 16) throw new Error('expected mono PCM16 recording');
  const samples = new Int16Array(Math.floor(data.size / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = wav.readInt16LE(data.offset + i * 2);
  return { samples, rate };
};

const frequencyPower = (samples, rate, frequency) => {
  const coefficient = 2 * Math.cos(2 * Math.PI * frequency / rate);
  let previous = 0;
  let previous2 = 0;
  for (const sample of samples) {
    const current = sample + coefficient * previous - previous2;
    previous2 = previous;
    previous = current;
  }
  return previous * previous + previous2 * previous2 - coefficient * previous * previous2;
};

const dominantFrequency = (wav, expected) => {
  const { samples, rate } = wavSamples(wav);
  const windowSize = Math.floor(rate / 2);
  let run = 0;
  let bestRun = 0;
  let bestHz = 0;
  let bestPower = -1;
  let bestProminence = 0;

  for (let start = 0; start + windowSize <= samples.length; start += windowSize) {
    const window = samples.slice(start, start + windowSize);
    let energy = 0;
    for (const sample of window) energy += sample * sample;
    if (energy / window.length < 1000) {
      run = 0;
      continue;
    }

    let best = { hz: 0, power: -1 };
    let total = 0;
    for (let hz = 100; hz <= 1000; hz += 5) {
      const power = frequencyPower(window, rate, hz);
      total += power;
      if (power > best.power) best = { hz, power };
    }
    const prominence = total > 0 ? best.power / total : 0;
    if (Math.abs(best.hz - expected) <= 15 && prominence >= 0.1) {
      run += 1;
      if (run > bestRun) {
        bestRun = run;
        bestHz = best.hz;
        bestPower = best.power;
        bestProminence = prominence;
      }
    } else {
      run = 0;
    }
  }

  if (bestRun < 4) throw new Error(`expected sustained ${expected} Hz in four consecutive half-second windows`);
  return { hz: bestHz, power: bestPower, prominence: bestProminence };
};

const stopAndAnalyzeUpstream = async () => {
  if (!state.recording) throw new Error('upstream recording was not started');
  const { callSid, sid } = state.recording;
  try {
    await api('POST', `/Calls/${callSid}/Recordings/${sid}.json`, { Status: 'stopped' });
  } catch {
    // The far end may already have stopped it; metadata and WAV remain valid.
  }

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const metadata = await api('GET', `/Calls/${callSid}/Recordings/${sid}.json`);
    if (metadata.status === 'completed' || metadata.status === 'stopped' ||
      (metadata.duration !== null && metadata.duration !== undefined && Number(metadata.duration) >= 0)) {
      const measured = dominantFrequency(await apiAudio(`/Recordings/${sid}.wav`), 660);
      await deleteRecording();
      return measured;
    }
    await delay(500);
  }
  throw new Error('timed out waiting for the upstream recording');
};

const xml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
}[char]));

const toneWav = (frequency, seconds = 5, rate = 8000) => {
  const samples = seconds * rate;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    wav.writeInt16LE(Math.round(Math.sin(2 * Math.PI * frequency * i / rate) * 12000), 44 + i * 2);
  }
  return wav;
};

const bundle = recovering ? null : await readFile(new URL('../dist/browser/voiceml-rtc.min.js', import.meta.url));
const tone = recovering ? null : toneWav(440);
const server = recovering ? null : http.createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>live media</title><body>live</body>');
  } else if (path === '/bundle.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript' });
    response.end(bundle);
  } else if (path === '/app') {
    response.writeHead(200, { 'Content-Type': 'text/xml' });
    response.end(`<Response><Dial callerId="${xml(did)}"><Number>${xml(did)}</Number></Dial></Response>`);
  } else if (path === '/number') {
    response.writeHead(200, { 'Content-Type': 'text/xml' });
    response.end(`<Response><Play loop="0">${xml(`${publicUrl}/tone.wav`)}</Play></Response>`);
  } else if (path === '/tone.wav') {
    response.writeHead(200, { 'Content-Type': 'audio/x-wav', 'Content-Length': tone.length });
    response.end(tone);
  } else {
    response.writeHead(404);
    response.end();
  }
});

if (!recovering) await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
let browser;
let clean = false;
let output;

const cleanup = async () => {
  const errors = [];
  if (browser) await browser.close().catch((error) => errors.push(error.message));
  if (server) await new Promise((resolve) => server.close(resolve));

  try {
    await waitForDidTerminal(false);
  } catch (error) {
    console.error(scrub(`call cleanup is incomplete; recovery state retained at ${stateFile}: ${error.message}`));
    return;
  }

  if (state.recording || state.recordingIntent) {
    try {
      await reconcileRecording();
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (state.number) {
    try {
      const current = await api('GET', numberPath);
      const fields = [
        'voice_url', 'voice_method', 'voice_application_sid', 'voice_fallback_url',
        'voice_fallback_method', 'status_callback', 'status_callback_method',
      ];
      const normalized = (field, value) => value || (field.endsWith('_method') ? 'POST' : '');
      const matches = (expected) => fields.every((field) => normalized(field, current[field]) === normalized(field, expected[field]));
      const restored = matches(state.number);
      const temporary = {
        voice_url: `${publicUrl}/number`,
        voice_method: 'POST',
        voice_application_sid: '',
        voice_fallback_url: '',
        voice_fallback_method: 'POST',
        status_callback: '',
        status_callback_method: 'POST',
      };
      if (!restored) {
        if (!matches(temporary)) {
          throw new Error('DID configuration changed by another writer; refusing to overwrite it');
        }
        await api('POST', numberPath, {
          VoiceUrl: state.number.voice_url,
          VoiceMethod: state.number.voice_method,
          VoiceApplicationSid: state.number.voice_application_sid,
          VoiceFallbackUrl: state.number.voice_fallback_url,
          VoiceFallbackMethod: state.number.voice_fallback_method,
          StatusCallback: state.number.status_callback,
          StatusCallbackMethod: state.number.status_callback_method,
        });
      }
      state.number = undefined;
      await saveState();
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (state.appSid || state.appIntent) {
    try {
      await reconcileNamed('app');
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (state.keySid || state.keyIntent) {
    try {
      await reconcileNamed('key');
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (errors.length === 0) {
    await rm(stateFile, { force: true });
    clean = true;
  } else {
    console.error(scrub(`cleanup needs attention; recovery state retained at ${stateFile}: ${errors.join('; ')}`));
  }
};

if (recovering) {
  await cleanup();
} else {
try {
  state.keyIntent = true;
  await saveState();
  const key = await api('POST', '/Keys.json', { FriendlyName: run });
  if (!key.sid || !key.secret) throw new Error('signing key response omitted sid or secret');
  signingSecret = key.secret;
  state.keySid = key.sid;
  await saveState();

  state.appIntent = true;
  await saveState();
  const app = await api('POST', '/Applications.json', {
    FriendlyName: run,
    VoiceUrl: `${publicUrl}/app`,
    VoiceMethod: 'POST',
  });
  state.appSid = app.sid;
  await saveState();

  const current = await api('GET', numberPath);
  state.number = {
    voice_url: current.voice_url || '',
    voice_method: current.voice_method || 'POST',
    voice_application_sid: current.voice_application_sid || '',
    voice_fallback_url: current.voice_fallback_url || '',
    voice_fallback_method: current.voice_fallback_method || 'POST',
    status_callback: current.status_callback || '',
    status_callback_method: current.status_callback_method || 'POST',
  };
  await saveState();
  await assertDidIdle();
  await api('POST', numberPath, {
    VoiceUrl: `${publicUrl}/number`,
    VoiceMethod: 'POST',
    VoiceApplicationSid: '',
    VoiceFallbackUrl: '',
    VoiceFallbackMethod: 'POST',
    StatusCallback: '',
    StatusCallbackMethod: 'POST',
  });
  await delay(15_000);

  const token = createAccessToken({
    accountSid,
    apiKeySid: key.sid,
    apiKeySecret: key.secret,
    identity,
    outgoingApplicationSid: state.appSid,
    ttlSeconds: 600,
  });
  const { address: nodeIP } = await lookup(host, { family: 4 });

  browser = await chromium.launch({
    headless: true,
    args: [
      `--host-resolver-rules=MAP ${alias} ${nodeIP}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`);
  await page.addScriptTag({ url: '/bundle.js' });
  await page.exposeFunction('startUpstreamRecording', startUpstreamRecording);
  await page.exposeFunction('stopAndAnalyzeUpstream', stopAndAnalyzeUpstream);
  await page.exposeFunction('assertDidIdle', assertDidIdle);

  const result = await page.evaluate(async ({ token: jwt, domain, destination, expectedIdentity }) => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const until = async (predicate, timeoutMs, label) => {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
        await sleep(100);
      }
    };
    const event = (target, name, timeoutMs) => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        target.removeListener(name, onEvent);
        target.removeListener('error', onError);
      };
      const onEvent = (value) => {
        cleanup();
        resolve(value);
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timeout: ${name}`));
      }, timeoutMs);
      target.once(name, onEvent);
      target.once('error', onError);
    });
    const sdkErrors = [];

    const localContext = new globalThis.AudioContext();
    const oscillator = localContext.createOscillator();
    oscillator.frequency.value = 660;
    const destinationStream = localContext.createMediaStreamDestination();
    oscillator.connect(destinationStream);
    oscillator.start();
    await localContext.resume();

    const device = new globalThis.VoiceML.Device(jwt, {
      fileInputStream: destinationStream.stream,
      sip: {
        domain,
        server: `wss://${domain}:8443`,
        registerExpires: 600,
        codecPreferences: ['pcmu'],
      },
    });
    device.on('error', (error) => sdkErrors.push(error.code ?? error.name ?? 'unknown'));

    let call;
    let remoteContext;
    let outcome;
    const cleanupPage = async () => {
      if (call && call.status() !== 'closed') call.disconnect();
      try {
        const unregistered = event(device, 'unregistered', 3000);
        await device.unregister();
        await unregistered;
      } catch {
        // destroy below is the backstop when unregistration cannot complete.
      }
      device.destroy();
      oscillator.stop();
      destinationStream.stream.getTracks().forEach((track) => track.stop());
      await localContext.close();
      if (remoteContext) await remoteContext.close();
    };

    try {
      const registered = event(device, 'registered', 20_000);
      await device.register();
      await registered;
      if (device.identity !== expectedIdentity) throw new Error('registered identity mismatch');

      const started = Date.now();
      await globalThis.assertDidIdle();
      call = await device.connect({ params: { To: destination } });
      call.on('error', (error) => sdkErrors.push(error.code ?? error.name ?? 'unknown'));
      const accepted = event(call, 'accept', 30_000);
      await accepted;
      const acceptedAt = Date.now();
      const connection = call.getPeerConnection();
      if (!connection) throw new Error('no RTCPeerConnection');
      await until(() => connection.connectionState === 'connected', 30_000, 'peer connection');
      await globalThis.startUpstreamRecording();

      const stats = async () => {
        const report = await connection.getStats();
        const value = { outbound: 0, inbound: 0, dtls: false, srtpCipher: '' };
        report.forEach((item) => {
          if (item.type === 'transport') {
            if (item.dtlsState === 'connected') value.dtls = true;
            if (item.srtpCipher) value.srtpCipher = item.srtpCipher;
          }
          if (item.type === 'outbound-rtp' && (item.kind === 'audio' || item.mediaType === 'audio')) {
            value.outbound += item.bytesSent || 0;
          }
          if (item.type === 'inbound-rtp' && (item.kind === 'audio' || item.mediaType === 'audio')) {
            value.inbound += item.bytesReceived || 0;
          }
        });
        return value;
      };

      const first = await stats();
      await sleep(2000);
      const second = await stats();
      if (!second.dtls || !second.srtpCipher) throw new Error('DTLS-SRTP transport is not connected');
      if (second.outbound <= first.outbound) throw new Error('outbound RTP bytes did not increase');
      if (second.inbound <= first.inbound) throw new Error('inbound RTP bytes did not increase');

      const remoteStream = call.getRemoteStream();
      if (!remoteStream) throw new Error('no remote MediaStream');
      const remoteTrack = remoteStream.getAudioTracks()[0];
      await until(() => remoteTrack && remoteTrack.readyState === 'live' && !remoteTrack.muted, 5000, 'remote audio track');
      remoteContext = new globalThis.AudioContext();
      await remoteContext.resume();
      if (remoteContext.state !== 'running') throw new Error('remote AudioContext is not running');
      const source = remoteContext.createMediaStreamSource(remoteStream);
      const analyser = remoteContext.createAnalyser();
      analyser.fftSize = 8192;
      source.connect(analyser);
      const bins = new Float32Array(analyser.frequencyBinCount);
      let measured;
      const listenStart = Date.now();
      while (!measured && Date.now() - listenStart < 15_000) {
        analyser.getFloatFrequencyData(bins);
        let best = 0;
        for (let i = 1; i < bins.length; i += 1) {
          if (bins[i] > bins[best]) best = i;
        }
        const hz = best * remoteContext.sampleRate / analyser.fftSize;
        if (bins[best] > -65 && Math.abs(hz - 440) <= 15) measured = { hz, db: bins[best] };
        else await sleep(100);
      }
      if (!measured) throw new Error('remote 440 Hz tone was not detected');
      const upstream = await globalThis.stopAndAnalyzeUpstream();
      const mediaAt = Date.now();

      const disconnected = event(call, 'disconnect', 10_000);
      call.disconnect();
      await disconnected;

      outcome = {
        identity: device.identity,
        status: call.status(),
        codec: call.codec,
        dtls: second.dtls,
        srtpCipher: second.srtpCipher,
        outboundIncrease: second.outbound - first.outbound,
        inboundIncrease: second.inbound - first.inbound,
        remoteHz: measured.hz,
        remoteDb: measured.db,
        upstreamHz: upstream.hz,
        acceptMs: acceptedAt - started,
        remoteToneMs: mediaAt - started,
        localDisconnected: call.status() === 'closed',
      };
    } finally {
      await cleanupPage();
    }
    if (sdkErrors.length) throw new Error(`SDK errors: ${sdkErrors.join(', ')}`);
    return outcome;
  }, { token, domain: alias, destination: did, expectedIdentity: identity });

  if (pageErrors.length) throw new Error(`page errors: ${pageErrors.map(scrub).join('; ')}`);
  await waitForDidTerminal(true);
  output = { node, ...result, remoteDisconnected: true };
} catch (error) {
  console.error(scrub(error?.stack ?? error));
  process.exitCode = 1;
} finally {
  await cleanup();
}
}

if (clean && output) {
  if (resultsFile) await writeFile(resultsFile, `${JSON.stringify(output, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify(output));
}

if (!clean) process.exitCode = 1;
