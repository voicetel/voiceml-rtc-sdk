// Watches one media connection of a meeting session. The browser recovers a
// short interruption by itself; a connection that failed, stays interrupted,
// or never comes up is reported once, so that recovery can replace it.

/** How long an interrupted media connection may take to heal by itself. */
export const MEDIA_INTERRUPTION_MS = 5_000;
/** How long a negotiated media connection may take to come up. */
export const MEDIA_CONNECT_MS = 15_000;

export interface MediaLinkEvents {
  onConnected(): void;
  /** The connection has to be replaced. Told once. */
  onLost(): void;
}

export class MediaLink {
  private readonly pc: RTCPeerConnection;
  private readonly events: MediaLinkEvents;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private negotiated = false;
  private ended = false;
  private failed = false;
  private readonly waits = new Set<() => void>();
  private readonly listener = (): void => { this.changed(); };

  constructor(pc: RTCPeerConnection, events: MediaLinkEvents) {
    this.pc = pc;
    this.events = events;
    pc.addEventListener?.('connectionstatechange', this.listener);
  }

  /** The descriptions were exchanged: from now on the connection has to come up. */
  expect(): void {
    if (this.negotiated || this.ended || !this.observable()) return;
    this.negotiated = true;
    if (!this.failed && !this.isConnected()) this.startTimer(MEDIA_CONNECT_MS);
  }

  /**
   * Resolves once a negotiated connection is up or no longer watched. A lost
   * one stays unready until it is replaced: the service holds a change of a
   * session back while its connection is down.
   */
  ready(): Promise<void> {
    if (!this.negotiated || this.ended || (this.isConnected() && !this.failed)) return Promise.resolve();
    return new Promise((resolve) => { this.waits.add(resolve); });
  }

  /** Ends the watch: the connection is replaced or closed. */
  stop(): void {
    this.ended = true;
    this.unwatch();
    this.settle();
  }

  private unwatch(): void {
    this.clearTimer();
    this.pc.removeEventListener?.('connectionstatechange', this.listener);
  }

  /** A browser that does not name the state is not judged by it. */
  private observable(): boolean {
    return typeof this.pc.connectionState === 'string';
  }

  private isConnected(): boolean {
    return this.pc.connectionState === 'connected';
  }

  private changed(): void {
    switch (this.pc.connectionState) {
      case 'connected':
        this.clearTimer();
        this.settle();
        this.events.onConnected();
        return;
      case 'disconnected':
        this.startTimer(MEDIA_INTERRUPTION_MS);
        return;
      case 'failed':
        this.lost();
        return;
      default:
        // 'new', 'connecting' and 'closed' leave a running limit as it is.
    }
  }

  private lost(): void {
    this.failed = true;
    this.unwatch();
    this.events.onLost();
  }

  private startTimer(limit: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.lost(); }, limit);
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private settle(): void {
    for (const resolve of this.waits) resolve();
    this.waits.clear();
  }
}
