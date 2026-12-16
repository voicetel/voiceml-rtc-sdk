// The SDK's log: one line per message, at the level set for the device.
//
// The levels are 's, by number and by name, and the default is the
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
 * wherever it stands, and so does the whole of an Authorization header.
 */
export function redact(message: string): string {
  return redactPushToken(message)
    .replace(/^((?:Proxy-)?Authorization:|X-VoiceML-Bridge-Token:).*$/gim, '$1 [redacted]')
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
  ) {
    this.shared = { threshold: LEVELS.indexOf(level) };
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

  trace(message: string): void {
    this.write(0, message, 'debug');
  }

  debug(message: string): void {
    this.write(1, message, 'debug');
  }

  info(message: string): void {
    this.write(2, message, 'log');
  }

  warn(message: string): void {
    this.write(3, message, 'warn');
  }

  error(message: string): void {
    this.write(4, message, 'error');
  }

  private write(level: number, message: string, method: 'debug' | 'log' | 'warn' | 'error'): void {
    const { threshold } = this.shared;
    if (level < threshold || threshold >= LEVELS.length - 1) {
      return;
    }

    console[method](`[${this.name}] ${redact(message)}`);
  }
}
