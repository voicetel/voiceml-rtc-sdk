// The live check of busy lamps, voicemail waiting and presence: real browser
// devices on the VoiceML test account, one watching the other.
//
//   npm run build && node scripts/live/presence.mjs         # every scenario but voicemail-count
//   node scripts/live/presence.mjs lamp voicemail           # some of them
//   VOICEML_LIVE_MAILBOX=<user> node scripts/live/presence.mjs voicemail-count
//
// voicemail-count needs a person: it waits for a voicemail to be left for that
// user of the test account's SIP domain, and then to be read.
//
// Settings are those of the live suite (env.mjs, docs/live-testing.md). What
// is printed carries no token, address, identity or entity tag.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isMainModule } from '../entry-point.mjs';
import { loadEnv, requireSettings } from './env.mjs';
import { CLEANUP_TIMEOUT_MS, OPERATION_TIMEOUT_MS, token, withDeadline } from './run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = path.join(here, '..', '..', 'dist', 'browser', 'voiceml-rtc.min.js');
const SCENARIO_TIMEOUT_MS = 120_000;
const PERSON_TIMEOUT_MS = 300_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What one SIP message on the socket shows, or null for a keep-alive. */
export function readSip(payload) {
  const [head] = String(payload).split('\r\n\r\n', 1);
  const [start, ...lines] = head.split('\r\n');
  const headers = new Map(lines.map((line) => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
  }));
  const method = /\s([A-Z]+)$/.exec(headers.get('cseq') ?? '')?.[1];
  if (!method) return null;
  const status = /^SIP\/2\.0 (\d{3})/.exec(start)?.[1];
  return {
    method,
    status: status === undefined ? undefined : Number(status),
    etag: headers.get('sip-etag'),
    ifMatch: headers.get('sip-if-match'),
    expires: headers.get('expires'),
    domain: headers.get('x-voiceml-domain'),
    callId: headers.get('call-id'),
    cseq: headers.get('cseq'),
  };
}

/** The platform's answers to the two open questions, without any value that names the account. */
export function facts(messages, domain) {
  const requests = new Map();
  let kept = 0;
  let rotated = 0;
  let registers = 0;
  let named = 0;
  let matching = 0;
  for (const message of messages) {
    const key = `${message.callId} ${message.cseq}`;
    if (message.status === undefined) {
      requests.set(key, message);
    } else if (message.status >= 200 && message.status < 300) {
      const request = requests.get(key);
      if (message.method === 'PUBLISH' && request?.ifMatch && request.expires !== '0' && message.etag) {
        if (message.etag === request.ifMatch) kept += 1;
        else rotated += 1;
      }
      if (message.method === 'REGISTER') {
        registers += 1;
        if (message.domain) named += 1;
        if (message.domain && message.domain.toLowerCase() === domain.toLowerCase()) matching += 1;
      }
    }
  }
  return {
    publishChanges: { entityTagKept: kept, entityTagRotated: rotated },
    registerAnswers: { total: registers, withDomainHeader: named, namingTheConfiguredDomain: matching },
  };
}

/** Counts answers by method and status. */
export function answers(messages) {
  const counts = {};
  for (const { method, status } of messages) {
    if (status !== undefined && status >= 200) {
      const key = `${method} ${status}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}

async function until(test, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await test()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

function expect(actual, wanted, what) {
  if (actual !== wanted) throw new Error(`${what}: ${String(actual)}, not ${wanted}`);
}

class Watcher {
  constructor(name, page, messages) {
    this.name = name;
    this.page = page;
    this.messages = messages;
  }
  run(method, ...args) {
    const work = this.page.evaluate(([m, a]) => globalThis.lab[m](...a), [method, args]);
    return withDeadline(work, OPERATION_TIMEOUT_MS, `${this.name}: ${method}`);
  }
  events() { return withDeadline(this.page.evaluate(() => globalThis.lab.events), OPERATION_TIMEOUT_MS, `${this.name}: events`); }
  /** A control's method, which must resolve with `ok`. */
  async ok(control, method, ...args) {
    const result = await this.run('control', control, method, ...args);
    if (result.status !== 'ok') throw new Error(`${this.name}: ${control}.${method} is ${result.status}: ${result.reason ?? result.name}`);
  }
  registered(times = 1) { return until(async () => (await this.run('registrations')) >= times, `${this.name}: registration ${times}`); }
  sees(kind, target, field, value, timeoutMs) {
    return until(async () => (await this.run(kind, target))[field] === value, `${this.name}: ${kind} ${field} ${value}`, timeoutMs);
  }
}

async function call(from, to, identity, watcher) {
  await from.run('connect', identity);
  await until(async () => (await to.events()).includes('incoming'), `${to.name}: incoming`);
  await watcher.sees('line', identity, 'state', 'ringing');
  await to.run('accept');
  await watcher.sees('line', identity, 'state', 'busy');
  await from.run('hangup');
  await watcher.sees('line', identity, 'state', 'idle');
}

/** A watches B's lamp; `renew` then replaces what both devices rest on, and a call still moves the lamp. */
async function lampSurvives({ open, ids }, renew) {
  const [a, b, c] = [await open('A', ids.a), await open('B', ids.b), await open('C', ids.c)];
  await a.ok('blf', 'watch', [ids.b]);
  await a.sees('line', ids.b, 'state', 'idle');
  await renew(a, ids.a, 'SUBSCRIBE');
  await a.sees('line', ids.b, 'subscription', 'active');
  await call(c, b, ids.b, a);
}

/** The same for the status B publishes. */
async function statusSurvives({ open, ids }, renew) {
  const [a, b] = [await open('A', ids.a), await open('B', ids.b)];
  await b.ok('presence', 'publish', { status: 'busy', note: 'before' });
  await a.ok('presence', 'watch', [ids.b]);
  await a.sees('entry', ids.b, 'status', 'busy');
  await renew(b, ids.b, 'PUBLISH');
  await renew(a, ids.a, 'SUBSCRIBE');
  await a.sees('entry', ids.b, 'subscription', 'active');
  await a.sees('entry', ids.b, 'status', 'busy');
  // What changes afterwards still arrives.
  await b.ok('presence', 'publish', { status: 'away' });
  await a.sees('entry', ids.b, 'status', 'away');
  await b.ok('presence', 'unpublish');
  await a.sees('entry', ids.b, 'status', 'unknown');
}

/** Loses the signalling connection, and waits for `method` to be taken on the next. */
async function reconnected(device, identity, method) {
  const since = device.messages.length;
  const registrations = await device.run('registrations');
  if ((await device.run('dropConnection')) < 1) throw new Error(`${device.name}: no connection to lose`);
  await device.registered(registrations + 1);
  await taken(device, method, since);
}

/** Gives the device a fresh token, and waits for `method` to be taken with it. */
const refreshed = (context) => async (device, identity, method) => {
  const since = device.messages.length;
  await device.run('updateToken', context.token(identity));
  await taken(device, method, since);
};

/** Waits until a device has sent a request again and the platform took it. */
async function taken(device, method, since) {
  await until(() => device.messages.slice(since).some((each) => each.method === method && each.status === 200), `${device.name}: ${method} taken again`, 40_000);
}

export const scenarios = {
  /** A watched line goes idle, ringing, busy and idle with a real call. */
  async lamp({ open, ids }) {
    const [a, b, c] = [await open('A', ids.a), await open('B', ids.b), await open('C', ids.c)];
    await a.ok('blf', 'watch', [ids.b]);
    await a.sees('line', ids.b, 'state', 'idle');
    await call(c, b, ids.b, a);
    await a.ok('blf', 'unwatch');
    expect(await a.run('lines'), 0, 'lines after unwatch()');
  },

  /** What one user publishes the other sees, through every status, and its removal. */
  async status({ open, ids }) {
    const [a, b] = [await open('A', ids.a), await open('B', ids.b)];
    await a.ok('presence', 'watch', [ids.b]);
    await a.sees('entry', ids.b, 'subscription', 'active');
    for (const status of ['available', 'busy', 'dnd', 'away', 'offline']) {
      await b.ok('presence', 'publish', { status, note: `note ${status}` });
      await a.sees('entry', ids.b, 'status', status);
      await a.sees('entry', ids.b, 'note', `note ${status}`);
    }
    await b.ok('presence', 'unpublish');
    await a.sees('entry', ids.b, 'status', 'unknown');
  },

  /** A lamp, and a published status, outlive the signalling connection. */
  'lamp-reconnect': (context) => lampSurvives(context, reconnected),
  'status-reconnect': (context) => statusSurvives(context, reconnected),

  /** A lamp, and a published status, outlive a fresh token. */
  'lamp-token': (context) => lampSurvives(context, refreshed(context)),
  'status-token': (context) => statusSurvives(context, refreshed(context)),

  /** Without `sip.domain`, and without waiting for register(): the watch is taken, and unwatch() finds it (#479). */
  async 'lamp-before-registration'({ open, ids }) {
    const a = await open('A', ids.a, { domain: false, wait: false });
    await a.ok('blf', 'watch', [ids.b]);
    await a.sees('line', ids.b, 'state', 'idle');
    await a.ok('blf', 'unwatch', [ids.b]);
    expect(await a.run('lines'), 0, 'lines after unwatch()');
  },

  /** The same for a status published. */
  async 'status-before-registration'({ open, ids }) {
    const b = await open('B', ids.b);
    const a = await open('A', ids.a, { domain: false, wait: false });
    await a.ok('presence', 'publish', { status: 'available' });
    await b.ok('presence', 'watch', [ids.a]);
    await b.sees('entry', ids.a, 'status', 'available');
    await a.ok('presence', 'unpublish');
    await b.sees('entry', ids.a, 'status', 'unknown');
  },

  /** An address in another domain is refused by the SDK, before anything is sent. */
  async 'foreign-address'({ open, ids }) {
    const a = await open('A', ids.a);
    for (const control of ['blf', 'presence']) {
      const result = await a.run('control', control, 'watch', [`sip:${ids.b}@another-account.example`]);
      expect(result.name, 'InvalidArgumentError', `${control}.watch() of a foreign address`);
    }
    expect(a.messages.some(({ method }) => method === 'SUBSCRIBE'), false, 'a SUBSCRIBE was sent');
  },

  /** The platform takes the subscription to the device's own mailbox. These identities have none, so it gives no counts. */
  async voicemail({ open, ids }) {
    const a = await open('A', ids.a);
    await a.ok('voicemail', 'watch');
    await taken(a, 'SUBSCRIBE', 0);
    await until(() => a.messages.some(({ method, status }) => method === 'NOTIFY' && status === 200), 'A: NOTIFY for the mailbox');
    if ((await a.events()).some((what) => what.startsWith('voicemail') && what.endsWith('refused'))) throw new Error('A: voicemail refused');
    await a.ok('voicemail', 'unwatch');
  },

  /** A voicemail left raises the count, and reading it clears it. A person does both. */
  async 'voicemail-count'({ open, settings }) {
    const a = await open('A', settings.VOICEML_LIVE_MAILBOX);
    await a.ok('voicemail', 'watch');
    await until(async () => (await a.run('voicemail'))?.subscription === 'active', 'A: voicemail active');
    const before = (await a.run('voicemail')).newMessages ?? 0;
    console.log(`     ${before} new now. Leave a voicemail for the test mailbox.`);
    await until(async () => ((await a.run('voicemail'))?.newMessages ?? 0) > before, 'the count to rise', PERSON_TIMEOUT_MS);
    console.log('     The count rose. Read the voicemail.');
    await until(async () => ((await a.run('voicemail'))?.newMessages ?? 0) <= before, 'the count to fall', PERSON_TIMEOUT_MS);
  },
};

/** The scenarios to run: those named, or every one that needs no person. */
export function selected(names) {
  const unknown = names.filter((name) => !Object.hasOwn(scenarios, name));
  if (unknown.length > 0) throw new Error(`Unknown scenario ${unknown.join(', ')}; known: ${Object.keys(scenarios).join(', ')}`);
  return names.length > 0 ? names : Object.keys(scenarios).filter((name) => name !== 'voicemail-count');
}

function serve() {
  const page = fs.readFileSync(path.join(here, 'presence.html'));
  const script = fs.readFileSync(bundle);
  const server = http.createServer((request, response) => {
    const isScript = request.url === '/voiceml-rtc.min.js';
    response.writeHead(200, { 'Content-Type': isScript ? 'text/javascript' : 'text/html' });
    response.end(isScript ? script : page);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function runScenario(name, browser, base, settings) {
  const devices = [];
  const contexts = [];
  const run = crypto.randomBytes(3).toString('hex');
  const ids = { a: `live_a_${run}`, b: `live_b_${run}`, c: `live_c_${run}` };
  const open = async (label, identity, { domain = true, wait = true } = {}) => {
    const context = await browser.newContext({ permissions: ['microphone'] });
    contexts.push(context);
    const page = await context.newPage();
    const messages = [];
    page.on('websocket', (socket) => {
      for (const event of ['framesent', 'framereceived']) {
        socket.on(event, ({ payload }) => {
          const message = readSip(payload);
          if (message) messages.push(message);
        });
      }
    });
    await page.goto(base);
    const device = new Watcher(label, page, messages);
    devices.push(device);
    await device.run('create', token(settings, identity), domain ? settings.VOICEML_SIP_DOMAIN : undefined);
    await device.run('register');
    if (wait) await device.registered();
    return device;
  };
  const started = Date.now();
  const result = { name, ok: true };
  try {
    const limit = name === 'voicemail-count' ? 2 * PERSON_TIMEOUT_MS + SCENARIO_TIMEOUT_MS : SCENARIO_TIMEOUT_MS;
    await withDeadline(scenarios[name]({ open, ids, settings, token: (identity) => token(settings, identity) }), limit, `the scenario ${name}`);
  } catch (error) {
    result.ok = false;
    result.error = error.message.replaceAll(settings.VOICEML_SIP_DOMAIN, '<domain>');
    result.seen = {};
    for (const device of devices) result.seen[device.name] = await device.events().catch(() => []);
  } finally {
    await Promise.all(devices.map((device) => withDeadline(device.run('destroy'), CLEANUP_TIMEOUT_MS, 'destroy').catch(() => undefined)));
    // The last messages, such as the removal of a status, go out before the page is closed.
    await sleep(500);
    await Promise.all(contexts.map((context) => withDeadline(context.close(), CLEANUP_TIMEOUT_MS, 'close').catch(() => undefined)));
  }
  result.ms = Date.now() - started;
  result.messages = devices.map((device) => device.messages);
  return result;
}

export async function main(names) {
  const chosen = selected(names);
  const needed = ['VOICEML_ACCOUNT_SID', 'VOICEML_KEY_SID', 'VOICEML_KEY_SECRET', 'VOICEML_APPLICATION_SID', 'VOICEML_SIP_DOMAIN'];
  if (chosen.includes('voicemail-count')) needed.push('VOICEML_LIVE_MAILBOX');
  const settings = requireSettings(loadEnv(), needed);
  if (!fs.existsSync(bundle)) throw new Error('No browser bundle: run npm run build first.');
  const server = await serve();
  let browser;
  try {
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
    console.log(`Chromium ${browser.version()}`);
    const results = [];
    for (const name of chosen) {
      const result = await runScenario(name, browser, `http://127.0.0.1:${server.address().port}/`, settings);
      results.push(result);
      console.log(`${result.ok ? 'PASS' : 'FAIL'} ${name} (${(result.ms / 1000).toFixed(1)} s)${result.ok ? '' : `: ${result.error}\n     seen: ${JSON.stringify(result.seen)}`}`);
      console.log(`     answers: ${JSON.stringify(answers(result.messages.flat()))}`);
    }
    console.log(JSON.stringify(facts(results.flatMap(({ messages }) => messages.flat()), settings.VOICEML_SIP_DOMAIN), null, 2));
    return results;
  } finally {
    await withDeadline(browser?.close(), CLEANUP_TIMEOUT_MS, 'browser close').catch(() => undefined);
    server.close();
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const results = await main(process.argv.slice(2));
    process.exitCode = results.every(({ ok }) => ok) ? 0 : 1;
  } catch (error) {
    console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
