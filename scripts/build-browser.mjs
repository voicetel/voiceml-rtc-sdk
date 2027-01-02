// Bundle the browser builds into dist/browser: the SDK with sip.js inside,
// for a <script> tag or a CDN, where there is no package manager to install
// the sip.js peer.
//
//   dist/browser/voiceml-rtc.min.js       an IIFE that sets the global VoiceML
//   dist/browser/voiceml-rtc.esm.min.js   the same as an ES module
//
// Both start from dist/esm (so run build:esm first) and carry a source map
// that leads back to src/ and to sip.js. Nothing is lowered: the target is
// the ES2022 the package is compiled to, and the runtime-support gate scans
// these files like the other builds. Each opens with a licence banner: the
// package's own licence, and the MIT notice of the sip.js it carries.
//
// The main builds are untouched: dist/esm and dist/cjs still import sip.js
// as a peer dependency.
//
// Usage: node scripts/build-browser.mjs   (npm run build:browser)

import { build } from 'esbuild';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './entry-point.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The global the IIFE bundle sets. */
export const GLOBAL_NAME = 'VoiceML';

/** The bundles, relative to the repository. */
export const BUNDLES = Object.freeze({
  iife: 'dist/browser/voiceml-rtc.min.js',
  esm: 'dist/browser/voiceml-rtc.esm.min.js',
});

/**
 * The size budget of each bundle, in bytes, minified and gzipped. A change
 * that crosses it has to say why, and raise it here.
 *
 * Constructor injection carries a runtime-adapted SIP.js session-description
 * handler beside the original browser handler: ordinary calls keep upstream
 * behavior, while custom constructors need the adapted media lifecycle. That
 * explicit parity copy accounts for the increase to these limits.
 *
 * The far-end REFER host check raises the gzipped limit slightly: it rebuilds
 * the target INVITE from the Refer-To user at this device's own registration
 * domain and refuses a foreign host before sending anything.
 *
 * The failure paths of a far-end transfer, of registration, of messaging and
 * of the audio controls (a hang-up, refusal or lost socket at the wrong
 * moment) raise both limits: each one is handled where it used to leave a
 * call, a promise or a microphone behind.
 *
 * The standalone meetings core (Meeting.connect, the voiceml-meeting/v1
 * signaling client and the frozen room model) adds its own browser code to
 * the same bundle; the microphone, simulcast camera and screen-share
 * publisher adds the capture and negotiation code; the receiving subscriber
 * adds subscription negotiation, layer choice, speaking detection and usage
 * reporting; the in-browser recorder adds the audio mixing, canvas video and
 * MediaRecorder capture; the bring-your-own-key meeting surface adds remote
 * track playback, lobby and notice events, and pre-join preview adoption;
 * the limits rise for that surface. The presence namespace wiring adds the
 * device.blf, device.voicemail and device.presence stubs; the limits rise
 * slightly for those.
 *
 * The meeting publisher applies a capture in a queued step of its own, after
 * re-checking the session, the budget mode, the source and whether a stop, a
 * forced removal or a newer device choice superseded the start meanwhile, so
 * a permission prompt no longer holds the queue; the minified limit rises for
 * that.
 *
 * The close of a session can land while a publish or an unpublish negotiation
 * waits for ICE gathering, so that wait can be ended at once and every awaited
 * step of a negotiation is followed by a check that the session is still open
 * on the connection it started on; both limits rise for those checks.
 *
 * The SIP transport keeps event subscriptions and a publication for the
 * presence programme: SUBSCRIBE dialogs that sip.js refreshes and that are
 * made again when the socket is replaced or the token updated, the NOTIFY
 * requests they are answered by, and PUBLISH requests carrying the entity tag
 * the platform grants, with their refresh and their recovery from a 412. That
 * adds about 15 KB minified and 4.3 KB gzipped, and both limits rise for it.
 * The subscription manager that caps those watches and asks for them again is
 * not in the bundle until the device wiring imports it, so a further rise is
 * expected for that.
 *
 * Busy lamp field is what imports it: with the manager come the entries the
 * presence surfaces share, an XML reader that needs no DOMParser and takes
 * linear time on hostile input, and the dialog-info document. About 13 KB
 * minified and 4.4 KB gzipped.
 *
 * Voicemail waiting adds its message summary and the state it keeps, about
 * 2 KB minified; both limits rise slightly for it.
 *
 * Presence adds the document it reads and writes, with the activities it
 * knows, and the publication it keeps; both limits rise for those.
 *
 * Making those changes one at a time, and giving up a watch that cannot be
 * made again, adds about 700 bytes minified; that limit rises for it.
 *
 * Keeping watches and the publication when the registrar names the domain
 * brings the bundle to 666,875 bytes minified; that limit rises for it.
 *
 * Re-watching a full set of watches before the old retry no longer counts the
 * replaced watches against the cap; that brings the bundle to 667,075 bytes
 * minified, so the minified limit rises for it.
 *
 * Reporting a preview that could not be published, silence for a recording
 * nobody speaks in, a refused voicemail watch and a camera that ended by itself
 * bring the bundle to 668,491 bytes minified and 169,102 gzipped; both limits
 * rise for them.
 *
 * The local tracks of a meeting, for a self view, bring the bundle to about
 * 669,200 bytes minified; that limit rises for them.
 *
 * Reporting a meeting's published mute and camera state on adoption, stop,
 * ended track and forced removal, and keeping the local microphone and camera
 * intent across a reconnect so the server is told it, brings the bundle to
 * 670,506 bytes minified; the minified limit rises for it.
 *
 * Retrying a publish the service refused because the session was opened again,
 * with the capture kept meanwhile and the same re-checks as a late one, brings
 * the bundle to about 672,600 bytes minified and 170,200 gzipped; both limits
 * rise for it.
 *
 * Trying a failed presence refresh again, telling the holder when it is given
 * up, and removing a publication under the entity tag of a change that was
 * still under way bring the bundle to about 674,800 bytes minified; the
 * minified limit rises for it.
 *
 * Turning the microphone, camera or screen share off while a meeting is
 * reconnecting, and keeping it off through the recovery, brings the bundle to
 * about 676,100 bytes minified and 171,200 gzipped; both limits rise for it.
 *
 * Watching a meeting's two media connections and replacing one that fails
 * brings it to about 679,700 bytes minified and 172,200 gzipped; both limits
 * rise for it.
 *
 * Counting received meeting bytes per stream, and running output device
 * changes in order with the elements added meanwhile, bring it to about
 * 681,100 bytes minified; the minified limit rises for it.
 *
 * Changing the microphone or camera while the pre-join preview is on, and
 * ending a watch the platform ended for good, bring it to about 682,100 bytes
 * minified; the minified limit rises for it.
 *
 * Preferring VP8 for published meeting video and keeping audio when the
 * service refuses an undecodable video codec bring it to about 684,200 bytes
 * minified and 173,600 gzipped; both limits rise for it.
 *
 * Reporting meeting media failure diagnostics (states, negotiation age,
 * candidate counts and pair status) without addresses brings it to about
 * 687,100 bytes minified and 174,500 gzipped; both limits rise for it.
 */
export const SIZE_BUDGET = Object.freeze({ minified: 688_000, gzipped: 175_000 });

// A licence text as lines of a block comment. A comment terminator inside
// the text is broken up, so that it cannot end the banner early.
const commented = (text) => text.trim().replace(/\*\//g, '* /').split(/\r?\n/).map((line) => ` * ${line}`.trimEnd()).join('\n');

/**
 * The licence banner both bundles open with: the package's own LICENSE, and
 * the MIT notice of sip.js, which the MIT licence requires in every copy.
 * `/*!` keeps it through minifiers that strip other comments.
 */
export function banner({ manifest, licence, sip, sipLicence }) {
  return [
    '/*!',
    ` * ${manifest.name} ${manifest.version}: browser bundle, with sip.js ${sip.version} inside.`,
    ` * ${manifest.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '') ?? manifest.homepage}`,
    ' *',
    commented(licence),
    ' *',
    ` * sip.js ${sip.version} (${sip.homepage ?? 'https://sipjs.com'}) is included under its licence:`,
    ' *',
    commented(sipLicence),
    ' */',
  ].join('\n');
}

export async function buildBrowser({ cwd = root } = {}) {
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const licence = readFileSync(join(cwd, 'LICENSE'), 'utf8');
  const sipDir = join(cwd, 'node_modules', 'sip.js');
  const sip = JSON.parse(readFileSync(join(sipDir, 'package.json'), 'utf8'));
  const sipLicence = readFileSync(join(sipDir, 'LICENSE.md'), 'utf8');
  mkdirSync(join(cwd, 'dist', 'browser'), { recursive: true });

  const common = {
    absWorkingDir: cwd,
    entryPoints: [join(cwd, 'dist', 'esm', 'index.js')],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: true,
    sourcesContent: true,
    // The banner carries the notices; no other comment is kept.
    legalComments: 'none',
    banner: { js: banner({ manifest, licence, sip, sipLicence }) },
    logLevel: 'warning',
  };
  await build({ ...common, format: 'iife', globalName: GLOBAL_NAME, outfile: join(cwd, BUNDLES.iife) });
  await build({ ...common, format: 'esm', outfile: join(cwd, BUNDLES.esm) });
}

if (isMainModule(import.meta.url)) {
  try {
    await buildBrowser();
  } catch (error) {
    console.error(`build-browser: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
