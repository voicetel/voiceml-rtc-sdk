#!/usr/bin/env node
// Manual live media matrix. Client-to-client is the default; the optional PSTN
// self-dial can be rejected by the carrier as busy and is not required for the
// client media evidence.

const mode = process.env.VOICEML_MODE || 'client';
if (mode !== 'client' && mode !== 'pstn') {
  throw new Error('VOICEML_MODE must be "client" or "pstn"');
}

await import(mode === 'client' ? './live-client-media.mjs' : './live-pstn-media.mjs');
