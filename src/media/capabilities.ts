// What the browser environment can do for audio device selection,
// diagnostics and hardware controls. Every flag is explicit: a control that
// the browser does not provide reports "unsupported" and is not emulated.

/** Whether a browser feature is available to the SDK. */
export type SupportState = 'supported' | 'unsupported';

/** The browser features the audio surface depends on, by name. */
export interface AudioCapabilities {
  /** Opening a microphone or another input stream with `getUserMedia`. */
  getUserMedia: SupportState;
  /** Screen or window capture with `getDisplayMedia`. Not used for voice calls; reported for diagnostics. */
  getDisplayMedia: SupportState;
  /** Listing microphones and speakers with `enumerateDevices`. */
  enumerateDevices: SupportState;
  /** Being told when devices are plugged in or taken out. */
  deviceChange: SupportState;
  /** Routing playback to a chosen speaker with `HTMLMediaElement.setSinkId`. */
  outputSelection: SupportState;
  /** Playing a test tone through an audio element. */
  outputPlayback: SupportState;
  /** Web Audio (`AudioContext`), which measures input levels and plays tones. */
  audioContext: SupportState;
  /** Measuring the microphone level with the SDK's volume meter. */
  inputVolume: SupportState;
  /** Querying microphone permission without prompting, through `navigator.permissions`. */
  permissionQuery: SupportState;
  /** Receiving hardware and system media controls through `navigator.mediaSession`. */
  mediaSession: SupportState;
  /** Reporting microphone activity (the mute state) to the system through Media Session. */
  microphoneActivity: SupportState;
  /** Controlling Bluetooth headset call buttons or HFP call state. Browsers expose no such API. */
  bluetoothHeadsetControl: SupportState;
}

/** Hardware-control capabilities, also part of {@link AudioCapabilities}. */
export type HardwareControlCapabilities = Pick<
  AudioCapabilities,
  'mediaSession' | 'microphoneActivity' | 'bluetoothHeadsetControl'
>;

/** Overrides for capabilities the audio helper detected when it was made. */
export interface AudioCapabilityOverrides {
  outputSelection?: SupportState | undefined;
  inputVolume?: SupportState | undefined;
}

const support = (value: unknown): SupportState => (typeof value === 'function' ? 'supported' : 'unsupported');

function mediaSupports(media: MediaDevices | undefined, read: (media: MediaDevices) => unknown): SupportState {
  return media === undefined ? 'unsupported' : support(read(media));
}

function mediaSessionOf(): MediaSession | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.mediaSession;
}

function permissionsOf(): Permissions | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.permissions;
}

function audioContextCapability(): SupportState {
  return support(typeof AudioContext === 'undefined' ? undefined : AudioContext);
}

function outputSelectionCapability(): SupportState {
  if (typeof HTMLAudioElement === 'undefined') {
    return 'unsupported';
  }
  return support(HTMLAudioElement.prototype.setSinkId);
}

function outputPlaybackCapability(): SupportState {
  return support(typeof Audio === 'undefined' ? undefined : Audio);
}

function permissionQueryCapability(): SupportState {
  const permissions = permissionsOf();
  return permissions === undefined ? 'unsupported' : support(permissions.query);
}

/** The hardware-control capabilities of the current browser. */
export function hardwareCapabilities(): HardwareControlCapabilities {
  const mediaSession = mediaSessionOf();
  return {
    mediaSession: mediaSession === undefined ? 'unsupported' : support(mediaSession.setActionHandler),
    microphoneActivity: mediaSession === undefined ? 'unsupported' : support(mediaSession.setMicrophoneActive),
    // Browsers list Bluetooth headsets as ordinary audio devices and route
    // their audio. They expose no API for headset call buttons or HFP state.
    bluetoothHeadsetControl: 'unsupported',
  };
}

/** Reads the audio capabilities of the current browser and media devices. */
export function audioCapabilities(media?: MediaDevices, overrides: AudioCapabilityOverrides = {}): AudioCapabilities {
  const audioContext = audioContextCapability();
  return {
    getUserMedia: mediaSupports(media, (devices) => devices.getUserMedia),
    getDisplayMedia: mediaSupports(media, (devices) => devices.getDisplayMedia),
    enumerateDevices: mediaSupports(media, (devices) => devices.enumerateDevices),
    deviceChange: mediaSupports(media, (devices) => devices.addEventListener),
    outputSelection: overrides.outputSelection ?? outputSelectionCapability(),
    outputPlayback: outputPlaybackCapability(),
    audioContext,
    inputVolume: overrides.inputVolume ?? audioContext,
    permissionQuery: permissionQueryCapability(),
    ...hardwareCapabilities(),
  };
}
