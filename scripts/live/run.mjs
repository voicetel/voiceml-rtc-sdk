// The live suite: real browser phones on the VoiceML test account.
//
// Headless Chromium, with a simulated microphone, runs the built browser
// bundle (dist/browser/voiceml-rtc.min.js) against the platform. Each phone
// is its own browser context, as two people on two computers are. Calls go
// through the test call flow that live:setup published, so they cross the
// platform's media server exactly like real calls. No phone number is
// dialled and no customer account is used.
//
//   npm run build && npm run test:live            # every scenario
//   npm run test:live -- hold forked-ring         # some of them
//
// Settings: see env.mjs and docs/live-testing.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isMainModule } from '../entry-point.mjs';
import { loadEnv, requireSettings } from './env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = path.join(here, '..', '..', 'dist', 'browser', 'voiceml-rtc.min.js');

/** An access token for one identity, signed with the test account's key. */
export function token(settings, identity, now = Math.floor(Date.now() / 1000)) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  const claims = encode({
    iss: settings.VOICEML_KEY_SID, sub: settings.VOICEML_ACCOUNT_SID, iat: now, exp: now + 900,
    jti: `${settings.VOICEML_KEY_SID}-${crypto.randomUUID()}`,
    grants: { identity, voice: { incoming: { allow: true }, outgoing: { application_sid: settings.VOICEML_APPLICATION_SID } } },
  });
  const signature = crypto.createHmac('sha256', settings.VOICEML_KEY_SECRET).update(`${header}.${claims}`).digest('base64url');
  return `${header}.${claims}.${signature}`;
}

function serve() {
  const page = fs.readFileSync(path.join(here, 'phone.html'));
  const script = fs.readFileSync(bundle);
  const server = http.createServer((request, response) => {
    const body = request.url === '/voiceml-rtc.min.js' ? script : page;
    response.writeHead(200, { 'Content-Type': request.url.endsWith('.js') ? 'text/javascript' : 'text/html' });
    response.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Bounds one page operation, so a blocked connection cannot hang the suite. */
export const START_TIMEOUT_MS = 15_000;
export const CONNECT_TIMEOUT_MS = 15_000;
export const OPERATION_TIMEOUT_MS = 15_000;
export const CLEANUP_TIMEOUT_MS = 5_000;
export const DEFAULT_SUITE_TIMEOUT_MS = 180_000;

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

/** Waits for `test` to hold, polling, and says what was seen when it does not. */
async function until(test, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await test()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

class Phone {
  constructor(name, page) { this.name = name; this.page = page; }
  run(method, ...args) {
    const work = this.page.evaluate(([m, a]) => globalThis.lab[m](...a), [method, args]);
    const timeout = method === 'start' ? START_TIMEOUT_MS : method === 'connect' ? CONNECT_TIMEOUT_MS : OPERATION_TIMEOUT_MS;
    return withDeadline(work, timeout, `${this.name}: ${method}`);
  }
  events() {
    return withDeadline(
      this.page.evaluate(() => globalThis.lab.events.map((e) => e.what)),
      OPERATION_TIMEOUT_MS,
      `${this.name}: events`,
    );
  }
  destroy() {
    return withDeadline(
      this.page.evaluate(() => globalThis.lab.destroy()),
      CLEANUP_TIMEOUT_MS,
      `${this.name}: destroy`,
    );
  }
  async saw(event) { return (await this.events()).includes(event); }
  status() { return this.run('status'); }
  async waitFor(event, timeoutMs) { await until(() => this.saw(event), `${this.name}: ${event}`, timeoutMs); }
  async waitStatus(status, timeoutMs) { await until(async () => (await this.status()) === status, `${this.name}: status ${status}`, timeoutMs); }
  /** Audio arrives: the inbound byte count grows over a second. */
  async hearsAudio() {
    const before = await this.run('inbound');
    await sleep(1500);
    const after = await this.run('inbound');
    return after.bytes > before.bytes;
  }
}

async function openPhone(browser, base, settings, name, identity) {
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  try {
    await page.goto(base);
    const phone = new Phone(name, page);
    await phone.run('start', token(settings, identity), settings.VOICEML_SIP_DOMAIN);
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

const ids = (run) => ({ a: `live_a_${run}`, b: `live_b_${run}` });

export const scenarios = {
  /** A call between two clients connects with audio both ways and ends from either side. */
  async call({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    await b.run('hangup');
    await a.waitFor('disconnect');
  },

  /** Hold and resume keep the call, on the caller's side and on the callee's (#355). */
  async hold({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await connected(a, b, ib);
    for (const [holder, other] of [[a, b], [b, a]]) {
      if (!(await holder.run('hold', true))) throw new Error(`${holder.name}: the platform refused the hold`);
      await sleep(3000);
      if ((await holder.status()) !== 'open' || (await other.status()) !== 'open') {
        throw new Error(`the call ended while ${holder.name} held it`);
      }
      if (!(await holder.run('isOnHold'))) throw new Error(`${holder.name}: not on hold after the hold`);
      if (!(await holder.run('hold', false))) throw new Error(`${holder.name}: the platform refused the resume`);
      await until(() => holder.hearsAudio(), `${holder.name} hears audio after resuming`);
      await until(() => other.hearsAudio(), `${other.name} hears audio after ${holder.name} resumed`);
    }
    await hungUp(a, b);
  },

  /** Two registrations of one identity ring; once one answers, the other stops (#355). */
  async 'forked-ring'({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const a = await open('A', ia);
    const [b1, b2] = [await open('B1', ib), await open('B2', ib)];
    await a.run('connect', ib);
    await b1.waitFor('incoming');
    await b2.waitFor('incoming');
    await b1.run('accept');
    await b1.waitStatus('open');
    await until(async () => (await b2.saw('cancel')) || (await b2.status()) === 'closed', 'B2 to stop ringing once B1 answered', 8000);
    await hungUp(a, b1);
  },

  /** Declining an incoming call ends the caller's attempt. */
  async decline({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await a.run('connect', ib);
    await b.waitFor('incoming');
    await b.run('reject');
    await a.waitStatus('closed');
  },

  /** The caller hangs up while it rings: the callee stops ringing. */
  async 'caller-cancels'({ open, run }) {
    const { a: ia, b: ib } = ids(run);
    const [a, b] = [await open('A', ia), await open('B', ib)];
    await a.run('connect', ib);
    await b.waitFor('incoming');
    await a.run('hangup');
    await until(async () => (await b.saw('cancel')) || (await b.status()) === 'closed', 'B to stop ringing', 8000);
  },
};

async function runScenario(name, browser, base, settings) {
  const phones = [];
  const run = crypto.randomBytes(3).toString('hex');
  const open = async (label, identity) => {
    const phone = await openPhone(browser, base, settings, label, identity);
    phones.push(phone);
    return phone;
  };
  const started = Date.now();
  try {
    await scenarios[name]({ open, run });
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
  if (options.signal?.aborted) throw new Error('The live suite was interrupted.');
  const settings = requireSettings(loadEnv(), ['VOICEML_ACCOUNT_SID', 'VOICEML_KEY_SID', 'VOICEML_KEY_SECRET', 'VOICEML_APPLICATION_SID', 'VOICEML_SIP_DOMAIN']);
  if (!fs.existsSync(bundle)) throw new Error('No browser bundle: run npm run build first.');
  const timeoutMs = options.timeoutMs ?? (Number(process.env.VOICEML_LIVE_SUITE_TIMEOUT_MS) || DEFAULT_SUITE_TIMEOUT_MS);
  const server = await serve();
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
  const onSignal = (signal) => interrupt(`The live suite was interrupted by ${signal}.`, signal === 'SIGTERM' ? 143 : 130);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, onSignal);
  const onExternalAbort = () => interrupt('The live suite was interrupted.');
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The live suite exceeded ${timeoutMs} ms while running ${current}`)), timeoutMs);
    });
    void deadline.catch(() => undefined);
    const work = (async () => {
      browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
      const results = [];
      for (const name of selected) {
        current = name;
        const result = await runScenario(name, browser, `http://127.0.0.1:${server.address().port}/`, settings);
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
    server.close();
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const results = await main(process.argv.slice(2));
    process.exitCode = results.every((result) => result.ok) ? 0 : 1;
  } catch (error) {
    console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = process.exitCode || 1;
  }
}
