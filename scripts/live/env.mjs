// The live test environment's settings: the process environment, over a
// private env file that `npm run live:setup` writes. The file holds the
// test account's signing secret, so it lives outside the repository
// (~/.config/voiceml-rtc-live.env, or VOICEML_LIVE_ENV) with mode 0600.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const envPath = () =>
  process.env.VOICEML_LIVE_ENV || path.join(os.homedir(), '.config', 'voiceml-rtc-live.env');

/** Reads KEY=VALUE lines; blank lines and # comments are skipped. */
export function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) {
      values[match[1]] = match[2];
    }
  }
  return values;
}

export function loadEnv(file = envPath()) {
  const saved = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
  const merged = { ...saved };
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('VOICEML_') && value) {
      merged[key] = value;
    }
  }
  return merged;
}

export function saveEnv(values, file = envPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  fs.writeFileSync(file, body + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** The named settings, or an error naming every one that is missing. */
export function requireSettings(values, names) {
  const missing = names.filter((name) => !values[name]);
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(', ')}: set them in the environment or in ${envPath()} (see docs/live-testing.md).`);
  }
  return values;
}
