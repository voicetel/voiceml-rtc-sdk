// Whether the platform still answers on a socket.
//
// A browser goes on calling a WebSocket open long after the other end is
// gone: after a sleep, a change of network, or a NAT that forgot the
// connection. Nothing arrives on it, calls included, and nothing says so.
//
// 's platform sends a heartbeat, and its SDK gives up a socket on which
// nothing came for 15 seconds. This platform sends none, so it is asked, once
// nothing has come for a while and whenever the page wakes, and a socket on
// which nothing comes back is given up. With the usual interval that is the
// same 15 seconds. Whatever arrives counts as a sign of life.

/** How long the platform may take to answer. */
const ANSWER_MS = 5_000;

export interface LivenessOptions {
  /** How long nothing arrives before the platform is asked. Zero: only when check() asks. */
  intervalMs: number;
  /** Asks the platform something it answers. */
  ask(): void;
  /** Nothing came in time. */
  silent(): void;
}

export class Liveness {
  private running = false;
  /** The next question, or the deadline of the one that was asked. */
  private timer: ReturnType<typeof setTimeout> | undefined;
  private asking = false;

  constructor(private readonly options: LivenessOptions) {}

  /** There is a socket. */
  start(): void {
    this.running = true;
    this.heard();
  }

  /** There is none. */
  stop(): void {
    this.running = false;
    this.asking = false;
    clearTimeout(this.timer);
  }

  /** Something arrived on the socket. */
  heard(): void {
    if (!this.running) {
      return;
    }

    this.asking = false;
    clearTimeout(this.timer);
    if (this.options.intervalMs > 0) {
      this.timer = setTimeout(() => this.check(), this.options.intervalMs);
    }
  }

  /** Asks now, unless a question waits for its answer already. */
  check(): void {
    if (!this.running || this.asking) {
      return;
    }

    this.asking = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.stop();
      this.options.silent();
    }, ANSWER_MS);
    this.options.ask();
  }
}
