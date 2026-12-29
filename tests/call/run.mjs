// The mock call suite: browser phones calling each other through a mock SIP edge.
//
// Headless Chromium, with a simulated microphone, runs the built browser bundle
// (dist/browser/voiceml-rtc.min.js) against the mock edge in edge.mjs, on
// loopback. No platform, account or credential is involved, so it runs
// anywhere: on a developer's machine, in CI, and in a container with no
// network. Each phone is its own browser context.
//
// It proves the SDK's signalling and media setup against the wire forms the
// platform uses, as the SDK's own fixtures define them. It does not prove what
// the platform does with them: that is the live suite (docs/live-testing.md).
//
//   npm run build && npm run test:call            # every scenario
//   npm run test:call -- hold forked-ring         # some of them
//   npm run test:call -- --headed --verbose       # watch the browsers, and the wire

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { EDGE_DOMAIN, MockEdge, header, methodOf, parseDigest, userOf } from './edge.mjs';
import { isMainModule } from '../../scripts/entry-point.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = path.join(here, '..', '..', 'dist', 'browser', 'voiceml-rtc.min.js');
const page = path.join(here, 'phone.html');

export const START_TIMEOUT_MS = 15_000;
export const CONNECT_TIMEOUT_MS = 15_000;
export const OPERATION_TIMEOUT_MS = 15_000;
export const CLEANUP_TIMEOUT_MS = 5_000;
const DEFAULT_SUITE_TIMEOUT_MS = 300_000;

/** Bounds one page operation, so a blocked connection cannot hang the suite. */
export function withDeadline(work, timeoutMs, what) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** The scenario names to run, refusing inherited property names. */
export function selectedScenarios(names) {
  const unknown = names.filter((name) => !Object.hasOwn(scenarios, name));
  if (unknown.length > 0) throw new Error(`Unknown scenario ${unknown.join(', ')}; known: ${Object.keys(scenarios).join(', ')}`);
  return names.length > 0 ? names : Object.keys(scenarios);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for `test` to hold, polling, and says what was seen when it does not. */
async function until(test, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await test()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

function serve() {
  const html = fs.readFileSync(page);
  const script = fs.readFileSync(bundle);
  const server = http.createServer((request, response) => {
    const body = request.url === '/voiceml-rtc.min.js' ? script : html;
    response.writeHead(200, { 'Content-Type': request.url.endsWith('.js') ? 'text/javascript' : 'text/html' });
    response.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** A self-signed certificate for the edge of one run, made with openssl in a private temporary directory. */
function certificate(dir) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1', '-subj', `/CN=${EDGE_DOMAIN}`, '-addext', `subjectAltName=DNS:${EDGE_DOMAIN},IP:127.0.0.1`], { cwd: dir, stdio: 'ignore' });
  return { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };
}

/**
 * The mock edge behind a secure WebSocket on loopback, on a port of its own.
 * The edge carries its own WebSocket URL: the one address a phone may open a
 * WebSocket to.
 */
async function startEdge(dir, log) {
  const server = https.createServer(certificate(dir));
  const edge = new MockEdge({ log }).attach(server);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  edge.url = `wss://127.0.0.1:${server.address().port}`;
  return { server, edge };
}

/** Chromium's switches for an unattended call: a simulated microphone that needs no prompt, a page on loopback, and a certificate the harness made itself. */
function chromiumArgs() {
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  return [
    ...(root || process.env.VOICEML_CALL_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--ignore-certificate-errors',
    '--allow-insecure-localhost',
    '--disable-dev-shm-usage',
    // No host name resolves in this browser: the rule spares exactly the one
    // loopback literal the harness uses and answers every name, localhost
    // included, as not found. A WebSocket to a name, the SDK's own default
    // server included, fails inside the browser before a packet leaves.
    '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
    // Host candidates as plain addresses, so media needs no mDNS name resolved
    // (a multicast query) and the rule above cannot starve it.
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    // Chromium leaves loopback out of ICE by default. In a container with no
    // network it is the only interface, so without this switch gathering
    // completes with no candidate and the SDK ends the call (53405). The two
    // phones are the only peers on it, and a loopback candidate cannot leave
    // the machine.
    '--allow-loopback-in-peer-connection',
  ];
}

/**
 * One phone page. Besides driving it, the phone watches where its page
 * connects: every WebSocket must be the edge's, and no request may leave
 * loopback. The harness has no reason to reach anything else, so a page that
 * tries fails its scenario at the next step with the address it tried.
 */
class Phone {
  constructor(name, page, edgeOrigin) {
    this.name = name;
    this.page = page;
    /** What the page tried to send somewhere it may not. */
    this.leaks = [];
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).origin !== edgeOrigin) this.leaks.push(`WebSocket ${socket.url()}`);
    });
    page.on('request', (request) => {
      if (new URL(request.url()).hostname !== '127.0.0.1') this.leaks.push(`request ${request.url()}`);
    });
  }
  /** Throws once the page tried to reach anything but the edge and the pages on loopback. */
  assertLoopback() {
    if (this.leaks.length > 0) throw new Error(`${this.name} tried to leave loopback: ${this.leaks.join('; ')}`);
  }
  run(method, ...args) {
    this.assertLoopback();
    const work = this.page.evaluate(([m, a]) => globalThis.lab[m](...a), [method, args]);
    const timeout = method === 'start' ? START_TIMEOUT_MS : method === 'connect' ? CONNECT_TIMEOUT_MS : OPERATION_TIMEOUT_MS;
    return withDeadline(work, timeout, `${this.name}: ${method}`);
  }
  events() {
    this.assertLoopback();
    return withDeadline(this.page.evaluate(() => globalThis.lab.events), OPERATION_TIMEOUT_MS, `${this.name}: events`);
  }
  /** The detail of the first event named `what`, or null. */
  seen(what) {
    this.assertLoopback();
    return withDeadline(this.page.evaluate((w) => globalThis.lab.events.find((e) => e.what === w) ?? null, what), OPERATION_TIMEOUT_MS, `${this.name}: ${what}`);
  }
  destroy() {
    return withDeadline(this.page.evaluate(() => globalThis.lab.destroy()), CLEANUP_TIMEOUT_MS, `${this.name}: destroy`);
  }
  async saw(event) { return (await this.seen(event)) !== null; }
  status() { return this.run('status'); }
  async waitFor(event, timeoutMs) { await until(() => this.saw(event), `${this.name}: ${event}`, timeoutMs); }
  async waitStatus(status, timeoutMs) { await until(async () => (await this.status()) === status, `${this.name}: status ${status}`, timeoutMs); }
  /** Audio arrives: the inbound byte count grows over a second and a half. */
  async hearsAudio() {
    const before = await this.run('inbound');
    await sleep(1500);
    const after = await this.run('inbound');
    return after.bytes > before.bytes;
  }
}

async function openPhone(browser, base, edge, name, identity) {
  const context = await browser.newContext({ permissions: ['microphone'], ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const phone = new Phone(name, page, new URL(edge.url).origin);
  try {
    await page.goto(base);
    await phone.run('start', edge.token(identity), { domain: EDGE_DOMAIN, server: edge.url, iceServers: [] });
    await phone.waitFor('registered');
    phone.close = () => context.close();
    return phone;
  } catch (error) {
    await withDeadline(context.close(), CLEANUP_TIMEOUT_MS, `${name}: close`).catch(() => undefined);
    throw error;
  }
}

/** A calls B; B answers; both sides hear audio. */
async function connected(a, b, to) {
  await a.run('connect', to);
  await b.waitFor('incoming');
  await b.run('accept');
  await a.waitStatus('open');
  await b.waitStatus('open');
  await until(() => a.hearsAudio(), `${a.name} hears audio`);
  await until(() => b.hearsAudio(), `${b.name} hears audio`);
}

async function hungUp(a, b) {
  await a.run('hangup');
  await b.waitFor('disconnect');
  await a.waitStatus('closed');
}

const ids = (run) => ({ a: `mock_a_${run}`, b: `mock_b_${run}`, c: `mock_c_${run}` });

/** The wire of one call, as the edge saw it. */
const wire = (call) => call.messages.map((entry) => `${entry.from} ${entry.message.method || entry.message.status} ${header(entry.message, 'cseq')}`);

export const scenarios = {
  /** A phone registers through one Digest challenge, and its registration ends with it. */
  async register({ open, run, edge }) {
    const { a: ia } = ids(run);
    const a = await open('A', ia);
    if (edge.registered(ia) !== 1) throw new Error(`the edge has ${edge.registered(ia)} registrations of ${ia}`);
    const digest = parseDigest(edge.registrations.at(-1)?.authorization ?? '');
    if (digest.username !== ia) throw new Error(`registered as "${digest.username}"`);
    if (!digest.token) throw new Error('the Digest answer carried no token');
    if (edge.challenges !== 1) throw new Error(`the edge challenged ${edge.challenges} times for one registration`);
    await a.destroy();
    await until(() => edge.registered(ia) === 0, 'the registration to end with the phone', 8000);
  },

  /** A call rings, connects with audio both ways, is named by one CallSid on both sides, and ends from the callee. */
  async call({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    const challenges = edge.challenges;
    await a.run('connect', ib);
    await a.waitFor('ringing');
    await b.waitFor('incoming');
    await b.run('accept');
    await a.waitStatus('open');
    await b.waitStatus('open');
    if (edge.challenges !== challenges + 1) throw new Error(`the INVITE was challenged ${edge.challenges - challenges} times`);
    const call = edge.lastCall();
    if (call.caller !== ia) throw new Error(`the edge saw the caller as ${call.caller}`);
    if (!/^CA[0-9a-f]{32}$/.test(call.callSid)) throw new Error(`the call was named ${call.callSid}`);
    const [pa, pb] = [await a.run('parameters'), await b.run('parameters')];
    if (pa.CallSid !== call.callSid || pb.CallSid !== call.callSid) {
      throw new Error(`the CallSids differ: caller ${pa.CallSid}, callee ${pb.CallSid}, edge ${call.callSid}`);
    }
    if (!String(pb.From ?? '').includes(ia)) throw new Error(`the callee saw the caller as ${JSON.stringify(pb.From)}`);
    await b.run('hangup');
    await a.waitFor('disconnect');
    await a.waitStatus('closed');
    const byes = edge.requests('BYE');
    if (byes.length !== 1) throw new Error(`the edge saw ${byes.length} BYE requests:\n${wire(call).join('\n')}`);
  },

  /** Hold and resume keep the call, on the caller's side and on the callee's. */
  async hold({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    for (const [holder, other] of [[a, b], [b, a]]) {
      if (!(await holder.run('hold', true))) throw new Error(`${holder.name}: the edge refused the hold`);
      await sleep(3000);
      if ((await holder.status()) !== 'open' || (await other.status()) !== 'open') {
        throw new Error(`the call ended while ${holder.name} held it`);
      }
      if (!(await holder.run('isOnHold'))) throw new Error(`${holder.name}: not on hold after the hold`);
      if (!(await holder.run('hold', false))) throw new Error(`${holder.name}: the edge refused the resume`);
      await until(() => holder.hearsAudio(), `${holder.name} hears audio after resuming`);
      await until(() => other.hearsAudio(), `${other.name} hears audio after ${holder.name} resumed`);
    }
    await hungUp(a, b);
  },

  /** Two registrations of one identity ring; once one answers, the other stops. */
  async 'forked-ring'({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const a = await open('A', ia);
    const [b1, b2] = [await open('B1', ib), await open('B2', ib)];
    if (edge.registered(ib) !== 2) throw new Error(`the edge knows ${edge.registered(ib)} registrations of ${ib}, so the call could not fork`);
    await a.run('connect', ib);
    await b1.waitFor('incoming');
    await b2.waitFor('incoming');
    await b1.run('accept');
    await b1.waitStatus('open');
    await until(async () => (await b2.saw('cancel')) || (await b2.status()) === 'closed', 'B2 to stop ringing once B1 answered', 8000);
    if ((await a.status()) !== 'open') throw new Error("the caller's call did not stay up");
    await hungUp(a, b1);
  },

  /** Declining an incoming call ends the caller's attempt with the callee's refusal. */
  async decline({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await a.run('connect', ib);
    await b.waitFor('incoming');
    await b.run('reject');
    await a.waitStatus('closed');
    const call = edge.lastCall();
    const refusal = call.messages.find((entry) => entry.from === 'callee' && entry.message.status >= 300);
    if (!refusal) throw new Error(`the caller was not told the callee's refusal:\n${wire(call).join('\n')}`);
  },

  /** The caller hangs up while it rings: the callee stops ringing. */
  async 'caller-cancels'({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await a.run('connect', ib);
    await b.waitFor('incoming');
    await a.run('hangup');
    await until(async () => (await b.saw('cancel')) || (await b.status()) === 'closed', 'B to stop ringing', 8000);
    if (!edge.requests('CANCEL').some((message) => message.caller === undefined && header(message, 'call-id') === edge.lastCall().id)) {
      throw new Error('the edge saw no CANCEL for the call');
    }
  },

  /** A second call to a phone that is on a call is refused, and the first call goes on. */
  async busy({ open, run, edge }) {
    const { a: ia, b: ib, c: ic } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    const c = await open('C', ic);
    const calls = edge.calls.size;
    await c.run('connect', ib);
    await c.waitStatus('closed', 10000);
    const second = edge.lastCall();
    if (edge.calls.size !== calls + 1 || second.caller !== ic) throw new Error('the second call did not reach the edge');
    if (!second.messages.some((entry) => entry.from === 'callee' && entry.message.status >= 300)) {
      throw new Error(`the busy phone did not refuse the call:\n${wire(second).join('\n')}`);
    }
    if ((await a.status()) !== 'open' || (await b.status()) !== 'open') throw new Error('the first call did not survive the second');
    if (await b.saw('incoming-while-busy')) console.log('     the busy phone was asked, and its page refused');
    await hungUp(a, b);
  },

  /** The platform moves the callee to another phone with a REFER: the callee follows it, and the caller's leg ends. */
  async transfer({ open, run, edge }) {
    const { a: ia, b: ib, c: ic } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    const c = await open('C', ic);
    await connected(a, b, ib);
    const first = edge.lastCall();
    edge.refer(first, 'callee', ic, { referredBy: ia });
    await b.waitFor('reconnecting');
    await c.waitFor('incoming');
    await c.run('accept');
    await b.waitFor('reconnected');
    await b.waitStatus('open');
    await c.waitStatus('open');
    await a.waitFor('disconnect');
    await a.waitStatus('closed');
    const accepted = edge.responses(202).filter((message) => methodOf(message) === 'REFER');
    if (accepted.length !== 1) throw new Error(`the REFER was accepted ${accepted.length} times`);
    const second = edge.lastCall();
    if (second === first) throw new Error('the callee placed no call to the transfer target');
    if (second.caller !== ib || userOf(second.invite.uri) !== ic) {
      throw new Error(`the new call is ${second.caller} to ${second.invite.uri}, not ${ib} to ${ic}`);
    }
    if (!/^Referred-By:/im.test(second.invite.raw)) throw new Error('the new call does not say who referred it');
    await until(() => b.hearsAudio(), 'B hears audio after the transfer');
    await until(() => c.hearsAudio(), 'C hears audio');
    await hungUp(b, c);
  },

  /** Digits cross as SIP INFO from either side when the negotiated media has no telephone-event. */
  async digits({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    edge.infoDigits = true;
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    const call = edge.lastCall();
    if (!call.infoDigits) throw new Error('the offer kept telephone-event');
    await a.run('digits', '123');
    await until(() => call.digits === '123', `the edge to see A's digits (saw "${call.digits}")`);
    await b.run('digits', '45');
    await until(() => call.remoteDigits === '45', `the edge to see B's digits (saw "${call.remoteDigits}")`);
    if ((await a.status()) !== 'open' || (await b.status()) !== 'open') throw new Error('a digit ended the call');
    await hungUp(a, b);
  },

  /** Text crosses inside a call both ways: from a phone, and from the platform to a phone. */
  async message({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    await a.run('sendText', 'hello from A');
    await b.waitFor('messageReceived');
    await a.waitFor('messageSent');
    const received = await b.seen('messageReceived');
    if (received?.detail?.content !== 'hello from A') throw new Error(`B received ${JSON.stringify(received?.detail)}`);
    const call = edge.lastCall();
    if (call.texts.length !== 1 || !call.texts[0].body.includes('hello from A')) throw new Error('the text did not cross the edge');
    edge.say(call, 'caller', 'hello from the platform');
    await a.waitFor('messageReceived');
    const fromPlatform = await a.seen('messageReceived');
    if (fromPlatform?.detail?.content !== 'hello from the platform') throw new Error(`A received ${JSON.stringify(fromPlatform?.detail)}`);
    if ((await b.status()) !== 'open' || (await a.status()) !== 'open') throw new Error('a text ended the call');
    await hungUp(a, b);
  },

  /** Muting stops the outgoing audio without ending the call, and unmuting sends again. */
  async mute({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    if (!(await a.run('mute', true))) throw new Error('the call is not muted after mute()');
    if (await a.run('outboundEnabled')) throw new Error('the audio track is still enabled while muted');
    await a.waitFor('mute');
    if ((await b.status()) !== 'open') throw new Error('the call ended while muted');
    if (!(await a.run('mute', false))) throw new Error('the call is still muted after mute(false)');
    if (!(await a.run('outboundEnabled'))) throw new Error('the audio track is still disabled after unmuting');
    await until(() => b.hearsAudio(), 'B hears audio after the unmute');
    await hungUp(a, b);
  },

  /** The platform ends a call from its side: both phones see the call end. */
  async 'platform-hangup'({ open, run, edge }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    edge.endCall(edge.lastCall());
    await a.waitFor('disconnect');
    await b.waitFor('disconnect');
    await a.waitStatus('closed');
    await b.waitStatus('closed');
  },
};

async function runScenario(name, browser, base, edge) {
  const phones = [];
  const run = crypto.randomBytes(3).toString('hex');
  const open = async (label, identity) => {
    const phone = await openPhone(browser, base, edge, label, identity);
    phones.push(phone);
    return phone;
  };
  const started = Date.now();
  try {
    await scenarios[name]({ open, run, edge });
    for (const phone of phones) phone.assertLoopback();
    return { name, ok: true, ms: Date.now() - started };
  } catch (error) {
    const seen = {};
    for (const phone of phones) seen[phone.name] = await phone.events().catch(() => []);
    return { name, ok: false, ms: Date.now() - started, error: error.message, seen };
  } finally {
    await Promise.all(phones.map(async (phone) => {
      await phone.destroy().catch(() => undefined);
      await withDeadline(phone.close(), CLEANUP_TIMEOUT_MS, `${phone.name}: close`).catch(() => undefined);
    }));
  }
}

export async function main(names, options = {}) {
  const selected = selectedScenarios(names);
  if (options.signal?.aborted) throw new Error('The mock call suite was interrupted.');
  if (!fs.existsSync(bundle)) throw new Error('No browser bundle: run npm run build first.');
  const timeoutMs = options.timeoutMs ?? (Number(process.env.VOICEML_CALL_SUITE_TIMEOUT_MS) || DEFAULT_SUITE_TIMEOUT_MS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceml-rtc-mock-'));
  const pages = await serve();
  const { server, edge } = await startEdge(dir, options.log);
  let browser;
  let timer;
  let current = selected[0];
  let stopReject;
  const stopped = new Promise((_, reject) => {
    stopReject = reject;
  });
  void stopped.catch(() => undefined);
  const interrupt = (reason, code) => {
    if (code !== undefined) process.exitCode = code;
    stopReject(new Error(reason));
  };
  const onSignal = (signal) => interrupt(`The mock call suite was interrupted by ${signal}.`, signal === 'SIGTERM' ? 143 : 130);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, onSignal);
  const onExternalAbort = () => interrupt('The mock call suite was interrupted.');
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The mock call suite exceeded ${timeoutMs} ms while running ${current}`)), timeoutMs);
    });
    void deadline.catch(() => undefined);
    const work = (async () => {
      browser = await chromium.launch({ headless: !options.headed, args: chromiumArgs() });
      const results = [];
      for (const name of selected) {
        current = name;
        const result = await runScenario(name, browser, `http://127.0.0.1:${pages.address().port}/`, edge);
        results.push(result);
        console.log(`${result.ok ? 'PASS' : 'FAIL'} ${name} (${(result.ms / 1000).toFixed(1)} s)${result.ok ? '' : `: ${result.error}\n     seen: ${JSON.stringify(result.seen)}`}`);
      }
      return results;
    })();
    void work.catch(() => undefined);
    return await Promise.race([work, stopped, deadline]);
  } finally {
    clearTimeout(timer);
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, onSignal);
    options.signal?.removeEventListener('abort', onExternalAbort);
    await withDeadline(browser?.close(), CLEANUP_TIMEOUT_MS, 'browser close').catch(() => undefined);
    edge.close();
    server.close();
    pages.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  const flags = process.argv.slice(2).filter((arg) => arg.startsWith('--'));
  const names = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  const verbose = flags.includes('--verbose') || process.env.VOICEML_MOCK_TRACE === '1';
  try {
    const results = await main(names, {
      headed: flags.includes('--headed'),
      log: verbose ? (message) => console.error(message.raw.split('\r\n').filter((line, index, all) => line || index === all.length - 1).map((line) => `     ${line}`).join('\n')) : undefined,
    });
    const failed = results.filter((result) => !result.ok).length;
    console.log(`${results.length - failed}/${results.length} scenarios passed against the mock edge on loopback (signalling and media setup between two browsers; the live suite is the gate for the platform).`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (error) {
    console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = process.exitCode || 1;
  }
}
