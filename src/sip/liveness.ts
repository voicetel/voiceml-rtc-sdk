// Whether the platform still answers on a socket.
//
// A browser goes on calling a WebSocket open long after the other end is
// gone: after a sleep, a change of network, or a NAT that forgot the
// connection. Nothing arrives on it, calls included, and nothing says so.
// So the platform is asked, at an interval and whenever the page wakes, and
// a socket on which no answer comes is given up.

/** How long an answer may take when the page wakes, where a dead socket is likely. */
export const WAKE_ANSWER_MS = 5_000;
/** How long one may take otherwise: a slow network is not a dead one. */
const USUAL_ANSWER_MS = 10_000;

export interface LivenessOptions {
  /** How long after an answer the next question is asked. Zero: only when check() asks. */
  intervalMs: number;
  /** Asks the platform, and calls back with whatever it answers. */
  ask(answered: () => void): void;
  /** No answer came in time. */
  silent(): void;
}

export class Liveness {
  private running = false;
  /** The next question, or the deadline of the one that was asked. */
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: number | undefined;
  private asked = 0;

  constructor(private readonly options: LivenessOptions) {}

  /** There is a socket. */
  start(): void {
    this.stop();
    this.running = true;
    this.waitToAsk();
  }

  /** There is none. An answer still to come is to a question forgotten. */
  stop(): void {
    this.running = false;
    this.asked += 1;
    this.deadline = undefined;
    clearTimeout(this.timer);
  }

  /** Asks now. A question that waits for its answer is not asked again, but may have less time left. */
  check(answerMs = USUAL_ANSWER_MS): void {
    if (!this.running) {
      return;
    }

    const deadline = Date.now() + answerMs;
    const waiting = this.deadline !== undefined;
    if (this.deadline !== undefined && this.deadline <= deadline) {
      return;
    }

    this.deadline = deadline;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.stop();
      this.options.silent();
    }, answerMs);

    if (!waiting) {
      this.asked += 1;
      const question = this.asked;
      this.options.ask(() => {
        if (question === this.asked) {
          this.waitToAsk();
        }
      });
    }
  }

  private waitToAsk(): void {
    this.asked += 1;
    this.deadline = undefined;
    clearTimeout(this.timer);
    if (this.options.intervalMs > 0) {
      this.timer = setTimeout(() => this.check(), this.options.intervalMs);
    }
  }
}
