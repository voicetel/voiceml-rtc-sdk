// Prepares the VoiceML test account for the live suite, and can be run again
// at any time: it finds what it made before by name and changes only what
// differs.
//
//   1. Publishes the test call flow on voiceml.org: a <Dial> to the client the
//      caller names in To, so every live call runs through the platform's
//      media server as a real one does.
//   2. Points the account's "voiceml-rtc-live" Voice Application at it,
//      creating the application the first time.
//   3. Creates the "voiceml-rtc-live" API signing key the first time, and
//      keeps it after that.
//   4. Reads the account's SIP domain.
//
// It writes the results to the private env file (see env.mjs). Needs
// VOICEML_ACCOUNT_SID, VOICEML_AUTH_TOKEN and VOICEML_API_BASE.
//
//   npm run live:setup

import { isMainModule } from '../entry-point.mjs';
import { loadEnv, saveEnv, envPath, requireSettings } from './env.mjs';

export const NAME = 'voiceml-rtc-live';

// The callee's identity comes from the caller's To; Liquid escapes it.
export const CALL_FLOW =
  '<Response><Dial timeout="30" answerOnBridge="true"><Client>{{ To }}</Client></Dial></Response>';

export function restClient({ VOICEML_API_BASE, VOICEML_ACCOUNT_SID, VOICEML_AUTH_TOKEN }, fetchImpl = fetch) {
  const root = `${VOICEML_API_BASE.replace(/\/+$/, '')}/2010-04-01/Accounts/${VOICEML_ACCOUNT_SID}`;
  const auth = 'Basic ' + Buffer.from(`${VOICEML_ACCOUNT_SID}:${VOICEML_AUTH_TOKEN}`).toString('base64');
  return async (method, resource, form) => {
    const response = await fetchImpl(`${root}/${resource}`, {
      method,
      headers: { Authorization: auth, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const text = await response.text();
    if (!response.ok) {
      // The platform's own message, never the request: it carries no secret.
      throw new Error(`${method} ${resource}: HTTP ${response.status} ${text.slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : {};
  };
}

export async function publishCallFlow(fetchImpl = fetch, endpoint = 'https://voiceml.org/api/publish') {
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markup: CALL_FLOW }),
  });
  const body = await response.json();
  if (!response.ok || typeof body.url !== 'string') {
    throw new Error(`voiceml.org refused the call flow: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.url;
}

export async function ensureApplication(rest, voiceUrl) {
  const listed = await rest('GET', `Applications.json?FriendlyName=${NAME}`);
  const found = (listed.applications ?? []).find((app) => app.friendly_name === NAME);
  const form = { FriendlyName: NAME, VoiceUrl: voiceUrl, VoiceMethod: 'POST' };
  if (!found) {
    return (await rest('POST', 'Applications.json', form)).sid;
  }
  if (found.voice_url !== voiceUrl || found.voice_method !== 'POST') {
    await rest('POST', `Applications/${found.sid}.json`, form);
  }
  return found.sid;
}

export async function ensureKey(rest, saved) {
  if (saved.VOICEML_KEY_SID && saved.VOICEML_KEY_SECRET) {
    return { sid: saved.VOICEML_KEY_SID, secret: saved.VOICEML_KEY_SECRET };
  }
  const created = await rest('POST', 'Keys.json', { FriendlyName: NAME });
  if (!created.sid || !created.secret) {
    throw new Error('The platform created a key without returning its secret.');
  }
  return { sid: created.sid, secret: created.secret };
}

export async function sipDomain(rest, saved) {
  if (saved.VOICEML_SIP_DOMAIN) {
    return saved.VOICEML_SIP_DOMAIN;
  }
  const listed = await rest('GET', 'SIP/Domains.json');
  const domain = (listed.domains ?? []).map((entry) => entry.domain_name).find((name) => /\.vml\.voice\.tel$/i.test(name ?? ''));
  if (!domain) {
    throw new Error('The test account has no *.vml.voice.tel SIP domain; set VOICEML_SIP_DOMAIN.');
  }
  return domain.toLowerCase();
}

export async function setup(saved = loadEnv(), fetchImpl = fetch) {
  requireSettings(saved, ['VOICEML_ACCOUNT_SID', 'VOICEML_AUTH_TOKEN', 'VOICEML_API_BASE']);
  const rest = restClient(saved, fetchImpl);
  const voiceUrl = await publishCallFlow(fetchImpl);
  const application = await ensureApplication(rest, voiceUrl);
  // Resolve everything that can fail before creating the key, whose secret
  // is shown once and cannot be recovered if this run never saves it.
  const domain = await sipDomain(rest, saved);
  const key = await ensureKey(rest, saved);
  return {
    ...saved,
    VOICEML_APPLICATION_SID: application,
    VOICEML_KEY_SID: key.sid,
    VOICEML_KEY_SECRET: key.secret,
    VOICEML_SIP_DOMAIN: domain,
  };
}

if (isMainModule(import.meta.url)) {
  const values = await setup();
  saveEnv(values);
  console.log(`Saved to ${envPath()}: application ${values.VOICEML_APPLICATION_SID}, key ${values.VOICEML_KEY_SID}, domain ${values.VOICEML_SIP_DOMAIN}.`);
}
