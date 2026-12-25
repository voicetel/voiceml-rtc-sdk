// The SDK's log: one line per message, at the level set for the device.
//
// The levels are fixed, by number and by name, and the default is the
// same: errors only. Every message goes to the browser's console through
// the method of its level, so that a console can filter by it.

import { redactPushToken } from './push/contact-params.js';

/**
 * A log level: by name, or by number, 0 the most verbose and 5 silent.
 */
export type LogLevel = LogLevelName | LogLevelNumber;

export type LogLevelName = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type LogLevelNumber = 0 | 1 | 2 | 3 | 4 | 5;

const LEVELS: readonly LogLevelName[] = ['trace', 'debug', 'info', 'warn', 'error', 'silent'];

/**
 * Parses a level given by name or by number. What is not a level is the
 * default, `error`.
 */
export function parseLogLevel(level: LogLevel | undefined, fallback: LogLevelName = 'error'): LogLevelName {
  if (typeof level === 'number' && Number.isInteger(level) && level >= 0 && level < LEVELS.length) {
    return LEVELS[level];
  }

  if (typeof level === 'string' && (LEVELS as string[]).includes(level.toLowerCase())) {
    return level.toLowerCase() as LogLevelName;
  }

  return fallback;
}

/**
 * Takes the credentials out of a message. The access token is a password:
 * whoever reads it in a log can be the user until it expires, and a digest
 * response can be tried against guesses. Anything shaped like a token goes,
 * wherever it stands, and so does the whole of an Authorization, bridge-token
 * or reconnect header: a reconnect credential lets its holder take a call
 * over.
 */
export function redact(message: unknown): string {
  let text: string;
  if (typeof message === 'string') {
    text = message;
  } else if (message instanceof Error) {
    text = `${message.name}: ${message.message}`;
  } else {
    try {
      text = String(message);
    } catch {
      text = Object.prototype.toString.call(message);
    }
  }
  return redactPushToken(text)
    // SIP allows whitespace before the colon, and a value folded onto the
    // lines that follow, each starting with whitespace.
    .replace(/^((?:Proxy-)?Authorization|X-VoiceML-(?:Bridge-Token|Reconnect))[ \t]*:.*(?:\r?\n[ \t]+.*)*/gim, '$1: [redacted]')
    .replace(/\b(token|response)="[^"]*"/gi, '$1="[redacted]"')
    .replace(/\beyJ[\w-]*(?:\.[\w-]*){4}/g, '[redacted]')
    .replace(/\beyJ[\w-]*\.[\w-]+(?:\.[\w-]*)?/g, '[redacted]');
}

/**
 * A log for one part of the SDK. Every message passes through redact().
 */
export class Logger {
  // Shared with the logs made from this one, so that a change of level
  // reaches them all.
  private shared: { threshold: number };

  constructor(
    private readonly name: string,
    level: LogLevelName,
    shared?: { threshold: number },
  ) {
    this.shared = shared ?? { threshold: LEVELS.indexOf(level) };
  }

  setLevel(level: LogLevelName): void {
    this.shared.threshold = LEVELS.indexOf(level);
  }

  /** A log for another part, at the level of this one whatever it becomes. */
  named(name: string): Logger {
    const log = new Logger(name, 'error');
    log.shared = this.shared;
    return log;
  }

  trace(message: unknown, ...rest: unknown[]): void {
    this.write(0, [message, ...rest], 'debug');
  }

  debug(message: unknown, ...rest: unknown[]): void {
    this.write(1, [message, ...rest], 'debug');
  }

  info(message: unknown, ...rest: unknown[]): void {
    this.write(2, [message, ...rest], 'log');
  }

  warn(message: unknown, ...rest: unknown[]): void {
    this.write(3, [message, ...rest], 'warn');
  }

  error(message: unknown, ...rest: unknown[]): void {
    this.write(4, [message, ...rest], 'error');
  }

  private write(level: number, messages: readonly unknown[], method: 'debug' | 'log' | 'warn' | 'error'): void {
    const { threshold } = this.shared;
    if (level < threshold || threshold >= LEVELS.length - 1) {
      return;
    }

    const line = messages.map((message) => redact(message)).join(' ').replace(/\r\n|\r|\n/g, ' ');
    console[method](`[${this.name}] ${line}`);
  }

  // The static side of this class is the SDK's shared logger, the place the
  // root `Logger` export is: an application sets the
  // level of the whole SDK through it, and logs under the [VoiceML] prefix.
  // Every Device that was given no logLevel of its own follows this level.

  /** The level names, numbered as loglevel numbers them. */
  static get levels(): Readonly<Record<'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'SILENT', number>> {
    return Object.freeze({ TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, SILENT: 5 });
  }

  static trace(message: unknown, ...rest: unknown[]): void {
    root().logger.trace(message, ...rest);
  }

  static debug(message: unknown, ...rest: unknown[]): void {
    root().logger.debug(message, ...rest);
  }

  static info(message: unknown, ...rest: unknown[]): void {
    root().logger.info(message, ...rest);
  }

  static warn(message: unknown, ...rest: unknown[]): void {
    root().logger.warn(message, ...rest);
  }

  static error(message: unknown, ...rest: unknown[]): void {
    root().logger.error(message, ...rest);
  }

  /** Sets the shared level, by name or by number. Not persisted. */
  static setLevel(level: LogLevel): void {
    setRootLevel(level);
  }

  /** The same as `setLevel`: there is no persistence to be the default of. */
  static setDefaultLevel(level: LogLevel): void {
    setRootLevel(level);
  }

  /** Logs everything: the shared level becomes `trace`. */
  static enableAll(): void {
    setRootLevel('trace');
  }

  /** Logs nothing: the shared level becomes `silent`. */
  static disableAll(): void {
    setRootLevel('silent');
  }

  /** The shared level, as the number loglevel would give. */
  static getLevel(): LogLevelNumber {
    return root().shared.threshold as LogLevelNumber;
  }
}

// The shared root: the level the static side of the exported Logger sets,
// and the log a Device follows while it has no level of its own. It is made
// on first use, so that loading this module only defines things.
let rootState: { shared: { threshold: number }; logger: Logger } | undefined;

function root(): { shared: { threshold: number }; logger: Logger } {
  if (rootState === undefined) {
    const shared = { threshold: LEVELS.indexOf('error') };
    rootState = { shared, logger: new Logger('VoiceML', 'error', shared) };
  }
  return rootState;
}

// The logs that follow the shared level: the Devices that were given no
// logLevel of their own, until they are given one or are destroyed.
const followers = new Set<Logger>();

function rootLevelName(): LogLevelName {
  return LEVELS[root().shared.threshold];
}

function setRootLevel(level: LogLevel): void {
  const name = parseLogLevel(level);
  root().shared.threshold = LEVELS.indexOf(name);
  for (const log of followers) {
    log.setLevel(name);
  }
}

/** A log at the level of the shared Logger, following it until detached. */
export function followingLogger(name: string): Logger {
  const log = new Logger(name, rootLevelName());
  followers.add(log);
  return log;
}

/** Takes a log out of the shared Logger's following: its level is its own. */
export function detachLogger(log: Logger): void {
  followers.delete(log);
}
