// Per-Device browser media constructors and capture functions. Overrides never
// replace globals and never leak into another Device.

export interface MediaRuntimeOptions {
  enumerateDevices?: MediaDevices['enumerateDevices'];
  getUserMedia?: MediaDevices['getUserMedia'];
  MediaStream?: typeof MediaStream;
  RTCPeerConnection?: typeof RTCPeerConnection;
}

function globalStream(): typeof MediaStream | undefined {
  return typeof MediaStream === 'function' ? MediaStream : undefined;
}

function globalPeerConnection(): typeof RTCPeerConnection | undefined {
  return typeof RTCPeerConnection === 'function' ? RTCPeerConnection : undefined;
}

function nativeDevices(): MediaDevices | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
}

function nativeDeviceMethods(native: MediaDevices | undefined): Partial<MediaDevices> {
  const methods: Partial<MediaDevices> = {};
  if (!native) return methods;
  if (typeof native.enumerateDevices === 'function') methods.enumerateDevices = native.enumerateDevices.bind(native);
  if (typeof native.getUserMedia === 'function') methods.getUserMedia = native.getUserMedia.bind(native);
  if (typeof native.getDisplayMedia === 'function') methods.getDisplayMedia = native.getDisplayMedia.bind(native);
  if (typeof native.addEventListener === 'function') methods.addEventListener = native.addEventListener.bind(native);
  if (typeof native.removeEventListener === 'function') methods.removeEventListener = native.removeEventListener.bind(native);
  return methods;
}

function devicesOf(native: MediaDevices | undefined, options: MediaRuntimeOptions): MediaDevices | undefined {
  if (!native && !options.enumerateDevices && !options.getUserMedia) {
    return undefined;
  }

  const nativeMethods = nativeDeviceMethods(native);
  const enumerate = options.enumerateDevices ?? nativeMethods.enumerateDevices;
  const capture = options.getUserMedia ?? nativeMethods.getUserMedia;
  return {
    ...nativeMethods,
    enumerateDevices: enumerate ? () => enumerate() : undefined,
    getUserMedia: capture ? (constraints: MediaStreamConstraints) => capture(constraints) : undefined,
  } as unknown as MediaDevices;
}

export class MediaRuntime {
  readonly devices: MediaDevices | undefined;
  readonly customConstructors: boolean;
  private readonly streamConstructor: typeof MediaStream | undefined;
  private readonly peerConstructor: typeof RTCPeerConnection | undefined;

  constructor(options: MediaRuntimeOptions = {}) {
    this.devices = devicesOf(nativeDevices(), options);
    this.streamConstructor = options.MediaStream ?? globalStream();
    this.peerConstructor = options.RTCPeerConnection ?? globalPeerConnection();
    this.customConstructors = options.MediaStream !== undefined || options.RTCPeerConnection !== undefined;
  }

  get peerConnectionSupported(): boolean {
    return this.peerConstructor !== undefined;
  }

  async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    if (typeof this.devices?.getUserMedia !== 'function') {
      throw new Error('getUserMedia is not available.');
    }
    return this.devices.getUserMedia(constraints);
  }

  createStream(tracks?: MediaStreamTrack[]): MediaStream {
    const Constructor = this.streamConstructor;
    if (!Constructor) {
      throw new Error('MediaStream is not available.');
    }
    return tracks ? new Constructor(tracks) : new Constructor();
  }

  createPeerConnection(configuration?: RTCConfiguration): RTCPeerConnection {
    const Constructor = this.peerConstructor;
    if (!Constructor) {
      throw new Error('RTCPeerConnection is not available.');
    }
    return new Constructor(configuration);
  }
}
