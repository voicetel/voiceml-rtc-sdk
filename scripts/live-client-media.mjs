#!/usr/bin/env node
// Manual client-to-client WSS media check. Requires VOICEML_LIVE=1.
// Environment: VOICEML_ACCOUNT_SID, VOICEML_API_KEY, VOICEML_PUBLIC_URL and
// VOICEML_STATE_FILE. Optional: VOICEML_NODE, VOICEML_RESULTS, VOICEML_PORT,
// VOICEML_RECOVER=1. No DID, microphone, PSTN leg or recording bucket is used.

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import { createAccessToken } from '../examples/token-server/token.mjs';

if (process.env.VOICEML_LIVE !== '1') {
  throw new Error('Set VOICEML_LIVE=1 only when the scratch account and tunnel are ready');
}

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const accountSid = required('VOICEML_ACCOUNT_SID');
const apiKey = required('VOICEML_API_KEY');
const publicUrl = required('VOICEML_PUBLIC_URL').replace(/\/$/, '');
const stateFile = required('VOICEML_STATE_FILE');
const resultsFile = process.env.VOICEML_RESULTS;
const node = process.env.VOICEML_NODE || 'east-1';
const port = Number(process.env.VOICEML_PORT || 8090);
const host = `${node}.us.voiceml.voicetel.com`;
const base = `https://${host}/2010-04-01/Accounts/${accountSid}`;
const alias = `${accountSid.toLowerCase()}.vml.voice.tel`;
const suffix = randomBytes(4).toString('hex');
const run = `live-${Date.now().toString(36)}-${suffix}`;
const callerIdentity = `caller${suffix}`;
const calleeIdentity = `callee${suffix}`;
const callTarget = `client:${calleeIdentity}`;
const callWindowStart = new Date(Date.now() - 5000).toISOString();
let signingSecret = '';

const scrub = (value) => {
  let text = String(value)
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, '<jwt>')
    .replace(/\b[A-Z]{2}[0-9a-f]{32}\b/g, '<sid>')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1<credentials>@')
    .split(accountSid).join('<account>')
    .split(apiKey).join('<rest-key>')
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
  run,
  keyIntent: false,
  appIntent: false,
  callWindowStart,
  callTarget,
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

const callsToTarget = async (activeOnly = false) => {
  const form = { To: state.callTarget, PageSize: '100' };
  if (!activeOnly) form['StartTime>'] = state.callWindowStart || callWindowStart;
  return listAll('/Calls.json', 'calls', form);
};

const assertTargetIdle = async () => {
  const active = (await callsToTarget(true)).filter((call) => !terminalCallStates.has(call.status));
  if (active.length) throw new Error('call target has active calls; exclusive use is required');
};

const waitForCallsTerminal = async (requireCall = false) => {
  let sawCall = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const calls = await callsToTarget();
    if (calls.length) sawCall = true;
    if (sawCall && calls.every((call) => terminalCallStates.has(call.status))) return;
    if (!requireCall && calls.length === 0) return;
    await delay(500);
  }
  throw new Error('timed out waiting for client calls to reach a terminal state');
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

const xml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
}[char]));

const bundle = recovering ? null : await readFile(new URL('../dist/browser/voiceml-rtc.min.js', import.meta.url));
const server = recovering ? null : http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>client media</title><body>client</body>');
  } else if (url.pathname === '/bundle.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript' });
    response.end(bundle);
  } else if (url.pathname === '/app') {
    const callee = url.searchParams.get('callee') || calleeIdentity;
    if (!/^[A-Za-z0-9_]+$/.test(callee)) {
      response.writeHead(400);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/xml' });
    response.end(`<Response><Dial><Client>${xml(callee)}</Client></Dial></Response>`);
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
    await waitForCallsTerminal(false);
  } catch (error) {
    console.error(scrub(`call cleanup is incomplete; recovery state retained at ${stateFile}: ${error.message}`));
    return;
  }
  for (const kind of ['app', 'key']) {
    try {
      await reconcileNamed(kind);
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
    VoiceUrl: `${publicUrl}/app?callee=${encodeURIComponent(calleeIdentity)}`,
    VoiceMethod: 'POST',
  });
  state.appSid = app.sid;
  await saveState();
  await delay(5000);

  const callerToken = createAccessToken({
    accountSid,
    apiKeySid: key.sid,
    apiKeySecret: key.secret,
    identity: callerIdentity,
    outgoingApplicationSid: state.appSid,
    ttlSeconds: 600,
  });
  const calleeToken = createAccessToken({
    accountSid,
    apiKeySid: key.sid,
    apiKeySecret: key.secret,
    identity: calleeIdentity,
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
  await page.exposeFunction('assertTargetIdle', assertTargetIdle);

  const result = await page.evaluate(async ({
    callerJwt,
    calleeJwt,
    domain,
    callerId,
    calleeId,
    target,
  }) => {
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
    const contexts = [];

    const makeTone = (frequency) => {
      const context = new globalThis.AudioContext();
      contexts.push(context);
      const oscillator = context.createOscillator();
      oscillator.frequency.value = frequency;
      const destination = context.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      return { context, oscillator, stream: destination.stream };
    };
    const makeDevice = (jwt, tone) => {
      const device = new globalThis.VoiceML.Device(jwt, {
        fileInputStream: tone.stream,
        sip: {
          domain,
          server: `wss://${domain}:8443`,
          registerExpires: 600,
          codecPreferences: ['pcmu'],
        },
      });
      device.on('error', (error) => sdkErrors.push(error.code ?? error.name ?? 'unknown'));
      return device;
    };
    const measureTone = async (stream, expected) => {
      if (!stream) throw new Error('no remote MediaStream');
      const track = stream.getAudioTracks()[0];
      await until(() => track && track.readyState === 'live' && !track.muted, 5000, 'remote audio track');
      const context = new globalThis.AudioContext();
      contexts.push(context);
      await context.resume();
      if (context.state !== 'running') throw new Error('remote AudioContext is not running');
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 8192;
      source.connect(analyser);
      const bins = new Float32Array(analyser.frequencyBinCount);
      const start = Date.now();
      while (Date.now() - start < 15_000) {
        analyser.getFloatFrequencyData(bins);
        let best = 0;
        for (let i = 1; i < bins.length; i += 1) {
          if (bins[i] > bins[best]) best = i;
        }
        const hz = best * context.sampleRate / analyser.fftSize;
        if (bins[best] > -65 && Math.abs(hz - expected) <= 15) return { hz, db: bins[best] };
        await sleep(100);
      }
      throw new Error(`remote ${expected} Hz tone was not detected`);
    };
    const stats = async (connection) => {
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

    const callerTone = makeTone(660);
    const calleeTone = makeTone(880);
    const caller = makeDevice(callerJwt, callerTone);
    const callee = makeDevice(calleeJwt, calleeTone);
    let callerCall;
    let calleeCall;
    let outcome;

    const cleanupPage = async () => {
      if (callerCall && callerCall.status() !== 'closed') callerCall.disconnect();
      if (calleeCall && calleeCall.status() !== 'closed') calleeCall.disconnect();
      for (const device of [caller, callee]) {
        try {
          const unregistered = event(device, 'unregistered', 3000);
          await device.unregister();
          await unregistered;
        } catch {
          // destroy is the backstop when unregistration cannot complete.
        }
        device.destroy();
      }
      callerTone.oscillator.stop();
      calleeTone.oscillator.stop();
      callerTone.stream.getTracks().forEach((track) => track.stop());
      calleeTone.stream.getTracks().forEach((track) => track.stop());
      for (const context of contexts) await context.close();
    };

    try {
      const calleeRegistered = event(callee, 'registered', 20_000);
      await callee.register();
      await calleeRegistered;
      const callerRegistered = event(caller, 'registered', 20_000);
      await caller.register();
      await callerRegistered;
      if (caller.identity !== callerId || callee.identity !== calleeId) {
        throw new Error('registered identity mismatch');
      }

      const incoming = event(callee, 'incoming', 30_000);
      const started = Date.now();
      await globalThis.assertTargetIdle();
      callerCall = await caller.connect({ params: { To: target } });
      callerCall.on('error', (error) => sdkErrors.push(error.code ?? error.name ?? 'unknown'));
      calleeCall = await incoming;
      calleeCall.on('error', (error) => sdkErrors.push(error.code ?? error.name ?? 'unknown'));

      const callerAccepted = event(callerCall, 'accept', 30_000);
      const calleeAccepted = event(calleeCall, 'accept', 30_000);
      calleeCall.accept();
      await Promise.all([callerAccepted, calleeAccepted]);
      const acceptedAt = Date.now();
      const callerConnection = callerCall.getPeerConnection();
      const calleeConnection = calleeCall.getPeerConnection();
      if (!callerConnection || !calleeConnection) throw new Error('missing RTCPeerConnection');
      await until(() => callerConnection.connectionState === 'connected' && calleeConnection.connectionState === 'connected', 30_000, 'peer connections');

      const callerFirst = await stats(callerConnection);
      const calleeFirst = await stats(calleeConnection);
      await sleep(2000);
      const callerSecond = await stats(callerConnection);
      const calleeSecond = await stats(calleeConnection);
      for (const [name, first, second] of [['caller', callerFirst, callerSecond], ['callee', calleeFirst, calleeSecond]]) {
        if (!second.dtls || !second.srtpCipher) throw new Error(`${name} DTLS-SRTP transport is not connected`);
        if (second.outbound <= first.outbound) throw new Error(`${name} outbound RTP bytes did not increase`);
        if (second.inbound <= first.inbound) throw new Error(`${name} inbound RTP bytes did not increase`);
      }

      const callerRemote = await measureTone(callerCall.getRemoteStream(), 880);
      const calleeRemote = await measureTone(calleeCall.getRemoteStream(), 660);
      const mediaAt = Date.now();
      const callerDisconnected = event(callerCall, 'disconnect', 10_000);
      const calleeDisconnected = event(calleeCall, 'disconnect', 10_000);
      callerCall.disconnect();
      calleeCall.disconnect();
      await Promise.all([callerDisconnected, calleeDisconnected]);

      outcome = {
        caller: caller.identity,
        callee: callee.identity,
        callerCodec: callerCall.codec,
        calleeCodec: calleeCall.codec,
        callerDtls: callerSecond.dtls,
        calleeDtls: calleeSecond.dtls,
        callerSrtpCipher: callerSecond.srtpCipher,
        calleeSrtpCipher: calleeSecond.srtpCipher,
        callerOutboundIncrease: callerSecond.outbound - callerFirst.outbound,
        callerInboundIncrease: callerSecond.inbound - callerFirst.inbound,
        calleeOutboundIncrease: calleeSecond.outbound - calleeFirst.outbound,
        calleeInboundIncrease: calleeSecond.inbound - calleeFirst.inbound,
        callerRemoteHz: callerRemote.hz,
        calleeRemoteHz: calleeRemote.hz,
        acceptMs: acceptedAt - started,
        remoteToneMs: mediaAt - started,
        localDisconnected: callerCall.status() === 'closed' && calleeCall.status() === 'closed',
      };
    } finally {
      await cleanupPage();
    }
    if (sdkErrors.length) throw new Error(`SDK errors: ${sdkErrors.join(', ')}`);
    return outcome;
  }, {
    callerJwt: callerToken,
    calleeJwt: calleeToken,
    domain: alias,
    callerId: callerIdentity,
    calleeId: calleeIdentity,
    target: callTarget,
  });

  if (pageErrors.length) throw new Error(`page errors: ${pageErrors.map(scrub).join('; ')}`);
  await waitForCallsTerminal(true);
  output = { node, mode: 'client', ...result, remoteDisconnected: true };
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
