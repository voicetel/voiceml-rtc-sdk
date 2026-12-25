// The live suite's own logic, checked offline: tokens, the settings file and
// what setup asks of the platform. The live calls themselves run only with
// `npm run test:live` (docs/live-testing.md).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseEnv, saveEnv, loadEnv, requireSettings } from './env.mjs';
import { CALL_FLOW, NAME, ensureApplication, ensureKey, publishCallFlow, restClient, setup, sipDomain } from './setup.mjs';
import { main, scenarios, selectedScenarios, token } from './run.mjs';

const settings = {
  VOICEML_ACCOUNT_SID: 'AC' + '1'.repeat(32), VOICEML_KEY_SID: 'SK' + '2'.repeat(32), VOICEML_KEY_SECRET: crypto.randomBytes(16).toString('hex'),
  VOICEML_APPLICATION_SID: 'AP' + '3'.repeat(32),
};

test('a token is signed with the key and grants one identity', () => {
  const [header, claims, signature] = token(settings, 'live-a', 1000).split('.');
  const expected = crypto.createHmac('sha256', settings.VOICEML_KEY_SECRET).update(`${header}.${claims}`).digest('base64url');
  assert.equal(signature, expected);
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  const body = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(body.iss, settings.VOICEML_KEY_SID);
  assert.equal(body.sub, settings.VOICEML_ACCOUNT_SID);
  assert.equal(body.exp - body.iat, 900);
  assert.deepEqual(body.grants, { identity: 'live-a', voice: { incoming: { allow: true }, outgoing: { application_sid: settings.VOICEML_APPLICATION_SID } } });
});

test('the settings file is private and round-trips', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'live-')), 'nested', 'live.env');
  saveEnv({ VOICEML_A: 'one', VOICEML_EMPTY: '', VOICEML_B: 'two=three' }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(parseEnv(fs.readFileSync(file, 'utf8')), { VOICEML_A: 'one', VOICEML_B: 'two=three' });
  assert.deepEqual(parseEnv('# note\n\n  VOICEML_X = y \nnot a line\n'), { VOICEML_X: 'y' });
  process.env.VOICEML_A = 'from-env';
  try {
    assert.equal(loadEnv(file).VOICEML_A, 'from-env');
    assert.equal(loadEnv(file).VOICEML_B, 'two=three');
    assert.deepEqual(loadEnv(path.join(path.dirname(file), 'absent.env')).VOICEML_B, undefined);
  } finally {
    delete process.env.VOICEML_A;
  }
});

test('missing settings are all named at once, never their values', () => {
  assert.throws(() => requireSettings({ VOICEML_A: 'x' }, ['VOICEML_A', 'VOICEML_B', 'VOICEML_C']), /Missing VOICEML_B, VOICEML_C/);
  assert.deepEqual(requireSettings({ VOICEML_A: 'x' }, ['VOICEML_A']), { VOICEML_A: 'x' });
});

/** A fake platform: records requests and answers from a route table. */
function platform(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body, auth: init.headers?.Authorization });
    const key = `${init.method} ${url.replace(/^.*\/Accounts\/AC1+\//, '')}`;
    const answer = routes[key] ?? routes[url] ?? { status: 404, body: { message: 'no route ' + key } };
    return { ok: answer.status < 300, status: answer.status, text: async () => JSON.stringify(answer.body), json: async () => answer.body };
  };
  return { calls, fetchImpl };
}

const base = { ...settings, VOICEML_AUTH_TOKEN: 'token', VOICEML_API_BASE: 'https://east-1.example/' };
const published = { 'https://voiceml.org/api/publish': { status: 200, body: { url: 'https://voiceml.org/r/abc.xml?key=k' } } };

test('setup creates the application, the key and reads the domain the first time', async () => {
  const { calls, fetchImpl } = platform({
    ...published,
    [`GET Applications.json?FriendlyName=${NAME}`]: { status: 200, body: { applications: [] } },
    'POST Applications.json': { status: 201, body: { sid: 'AP9' } },
    'POST Keys.json': { status: 201, body: { sid: 'SK9', secret: 'new-secret' } },
    'GET SIP/Domains.json': { status: 200, body: { domains: [{ domain_name: 'other.example' }, { domain_name: 'Test.vml.voice.tel' }] } },
  });
  const { VOICEML_KEY_SID, VOICEML_KEY_SECRET, ...fresh } = base;
  assert.ok(VOICEML_KEY_SID && VOICEML_KEY_SECRET);
  const result = await setup(fresh, fetchImpl);
  assert.equal(result.VOICEML_APPLICATION_SID, 'AP9');
  assert.equal(result.VOICEML_KEY_SID, 'SK9');
  assert.equal(result.VOICEML_KEY_SECRET, 'new-secret');
  assert.equal(result.VOICEML_SIP_DOMAIN, 'test.vml.voice.tel');
  assert.deepEqual(JSON.parse(calls[0].body), { markup: CALL_FLOW });
  const created = calls.find((call) => call.method === 'POST' && call.url.endsWith('Applications.json'));
  assert.equal(new URLSearchParams(created.body).get('VoiceUrl'), 'https://voiceml.org/r/abc.xml?key=k');
  assert.equal(created.url, `https://east-1.example/2010-04-01/Accounts/${'AC' + '1'.repeat(32)}/Applications.json`);
  assert.equal(created.auth, 'Basic ' + Buffer.from(`${base.VOICEML_ACCOUNT_SID}:token`).toString('base64'));
});

test('setup run again keeps the key and changes only an application that differs', async () => {
  const same = { applications: [{ friendly_name: NAME, sid: 'AP7', voice_url: 'https://voiceml.org/r/abc.xml?key=k', voice_method: 'POST' }] };
  const rest = restClient(base, platform({ [`GET Applications.json?FriendlyName=${NAME}`]: { status: 200, body: same } }).fetchImpl);
  assert.equal(await ensureApplication(rest, 'https://voiceml.org/r/abc.xml?key=k'), 'AP7');
  const moved = platform({
    [`GET Applications.json?FriendlyName=${NAME}`]: { status: 200, body: same },
    'POST Applications/AP7.json': { status: 200, body: {} },
  });
  assert.equal(await ensureApplication(restClient(base, moved.fetchImpl), 'https://voiceml.org/r/new.xml?key=k'), 'AP7');
  assert.equal(moved.calls.at(-1).method, 'POST');
  assert.deepEqual(await ensureKey(rest, base), { sid: base.VOICEML_KEY_SID, secret: base.VOICEML_KEY_SECRET });
  assert.equal(await sipDomain(rest, { VOICEML_SIP_DOMAIN: 'kept.vml.voice.tel' }), 'kept.vml.voice.tel');
});

test('setup says what the platform or voiceml.org refused', async () => {
  const refused = restClient(base, platform({ 'POST Keys.json': { status: 401, body: { message: 'Authenticate' } } }).fetchImpl);
  await assert.rejects(ensureKey(refused, {}), /POST Keys.json: HTTP 401 .*Authenticate/);
  const secretless = restClient(base, platform({ 'POST Keys.json': { status: 201, body: { sid: 'SK1' } } }).fetchImpl);
  await assert.rejects(ensureKey(secretless, {}), /without returning its secret/);
  const noDomain = restClient(base, platform({ 'GET SIP/Domains.json': { status: 200, body: { domains: [] } } }).fetchImpl);
  await assert.rejects(sipDomain(noDomain, {}), /no \*\.vml\.voice\.tel SIP domain/);
  const invalid = platform({ 'https://voiceml.org/api/publish': { status: 422, body: { errors: [{ message: 'bad' }] } } });
  await assert.rejects(publishCallFlow(invalid.fetchImpl), /refused the call flow: .*bad/);
  await assert.rejects(setup({}, invalid.fetchImpl), /Missing VOICEML_ACCOUNT_SID, VOICEML_AUTH_TOKEN, VOICEML_API_BASE/);
});

test('a later setup failure does not orphan a newly created signing key', async () => {
  const { calls, fetchImpl } = platform({
    ...published,
    [`GET Applications.json?FriendlyName=${NAME}`]: { status: 200, body: { applications: [] } },
    'POST Applications.json': { status: 201, body: { sid: 'AP9' } },
    'POST Keys.json': { status: 201, body: { sid: 'SK9', secret: 'new-secret' } },
    'GET SIP/Domains.json': { status: 200, body: { domains: [] } },
  });
  const { VOICEML_KEY_SID, VOICEML_KEY_SECRET, ...fresh } = base;
  assert.ok(VOICEML_KEY_SID && VOICEML_KEY_SECRET);
  await assert.rejects(setup(fresh, fetchImpl), /no \*\.vml\.voice\.tel SIP domain/);
  assert.equal(calls.some((call) => call.method === 'POST' && call.url.endsWith('Keys.json')), false);
});

test('the suite refuses unknown and inherited scenario names', async () => {
  assert.throws(() => selectedScenarios(['toString']), /Unknown scenario toString/);
  assert.throws(() => selectedScenarios(['constructor']), /Unknown scenario constructor/);
  assert.deepEqual(selectedScenarios(['decline']), ['decline']);
  await assert.rejects(main(['toString']), /Unknown scenario toString/);
});

test('the decline scenario declines the incoming call and waits for the caller to close', async () => {
  const steps = [];
  const phone = (name) => ({
    name,
    async run(method, ...args) {
      steps.push(`${name}.run ${method}${args.length > 0 ? ` ${args.join(' ')}` : ''}`);
    },
    async waitFor(event) {
      steps.push(`${name}.waitFor ${event}`);
    },
    async waitStatus(status) {
      steps.push(`${name}.waitStatus ${status}`);
    },
    async events() {
      return [];
    },
    async saw() {
      return false;
    },
    async hearsAudio() {
      return true;
    },
    async destroy() {},
    async close() {},
  });
  await scenarios.decline({
    run: 'abc',
    open: async (label, identity) => {
      steps.push(`open ${label} ${identity}`);
      return phone(label);
    },
  });
  assert.deepEqual(steps, [
    'open A live_a_abc',
    'open B live_b_abc',
    'A.run connect live_b_abc',
    'B.waitFor incoming',
    'B.run reject',
    'A.waitStatus closed',
  ]);
});
