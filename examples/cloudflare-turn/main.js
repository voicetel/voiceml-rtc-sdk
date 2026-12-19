// Calls whose audio can go through Cloudflare Realtime TURN.
//
// The token server (../token-server, with TURN_KEY_ID and TURN_KEY_API_TOKEN
// set) answers { token, iceServers }. iceServers is ready for
// RTCPeerConnection, so it goes to the SDK as it is.
//
// How the SDK takes ICE servers:
// - `sip.iceServers` of the Device: the servers of every call. Fixed when the
//   Device is created; updateOptions() cannot change them.
// - `rtcConfiguration` of connect() and accept(): merged over the device's
//   configuration for that call alone. This is how a new call gets the
//   freshest credentials, and how a test can force the relay.
// A call keeps the credentials it started with for its whole life, ICE
// restarts included, so TURN_TTL_SECONDS on the server must outlast the
// longest call (the default, 24 hours, does).

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';

const $ = (id) => document.getElementById(id);
const log = (message) => ($('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`);
const describe = (error) => (isVoiceMLError(error) ? `${error.code} ${error.name}` : String(error?.message ?? error));

let device;
let activeCall;
/** The newest TURN credentials, renewed with the token. */
let iceServers;

async function fetchSession(identity) {
  const response = await fetch(`/api/voiceml/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  return response.json();
}

// What each new call uses: the newest credentials, and, for a test, relay
// candidates only, so the call has audio only if the relay works.
function rtcConfiguration() {
  return {
    ...(iceServers ? { iceServers } : {}),
    ...($('force-relay').checked ? { iceTransportPolicy: 'relay' } : {}),
  };
}

async function register() {
  const identity = $('identity').value.trim();
  const session = await fetchSession(identity);
  iceServers = session.iceServers;
  log(iceServers ? `Got ${iceServers.length} ICE server entries from the token server` : 'No TURN configured on the token server: STUN only');

  device = new Device(session.token, {
    logLevel: 'warn',
    // Every call's servers, unless rtcConfiguration names others.
    ...(iceServers ? { sip: { iceServers } } : {}),
  });

  device.on('registered', () => log(`Registered as ${device.identity}`));
  device.on('error', (error) => log(`Device error ${describe(error)}`));
  // One request renews both: the access token, and TURN credentials for the
  // calls that start from now on.
  device.on('tokenWillExpire', async () => {
    const fresh = await fetchSession(identity);
    device.updateToken(fresh.token);
    iceServers = fresh.iceServers ?? iceServers;
    log('Token and TURN credentials renewed');
  });
  device.on('incoming', (call) => {
    log(`Incoming call from ${call.parameters.From}`);
    track(call);
    $('answer').disabled = false;
  });

  await device.register();
  $('register').disabled = true;
  $('call').disabled = false;
  $('check-relay').disabled = !iceServers;
}

function track(call) {
  activeCall = call;
  $('hangup').disabled = false;
  call.on('accept', () => {
    $('answer').disabled = true;
    log('Connected');
  });
  call.on('error', (error) => log(`Call error ${describe(error)}`));
  const end = () => {
    activeCall = undefined;
    $('answer').disabled = true;
    $('hangup').disabled = true;
    log('Call ended');
  };
  call.on('disconnect', end);
  call.on('cancel', end);
}

async function placeCall() {
  const call = await device.connect({ params: { To: $('to').value.trim() }, rtcConfiguration: rtcConfiguration() });
  track(call);
}

// Without the SDK: can this browser, on this network, get a relay candidate
// from these servers? If none comes, TURN does not work from here.
async function checkRelay() {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
  const found = new Promise((resolve) => {
    pc.onicecandidate = ({ candidate }) => {
      if (candidate?.type === 'relay') resolve(`relay candidate ${candidate.protocol} ${candidate.address}:${candidate.port}`);
      if (!candidate) resolve(null);
    };
  });
  pc.createDataChannel('check');
  await pc.setLocalDescription(await pc.createOffer());
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 10_000));
  const result = await Promise.race([found, timeout]);
  pc.close();
  log(result ? `TURN works: ${result}` : 'No relay candidate: TURN is not reachable from this network');
}

const guarded = (action) => () => action().catch((error) => log(`Failed: ${describe(error)}`));

$('register').addEventListener('click', guarded(register));
$('call').addEventListener('click', guarded(placeCall));
$('check-relay').addEventListener('click', guarded(checkRelay));
$('answer').addEventListener('click', () => activeCall?.accept({ rtcConfiguration: rtcConfiguration() }));
$('hangup').addEventListener('click', () => activeCall?.disconnect());
