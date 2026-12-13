// The SDK's log: one line per message, at the level set for the device.
//
// The levels are 's, by number and by name, and the default is the
// same: errors only. Every message goes to the browser's console through
// the method of its level, so that a console can filter by it.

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

export class Logger {
  private threshold: number;

  constructor(
    private readonly name: string,
    level: LogLevelName,
  ) {
    this.threshold = LEVELS.indexOf(level);
  }

  setLevel(level: LogLevelName): void {
    this.threshold = LEVELS.indexOf(level);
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
    if (level < this.threshold || this.threshold >= LEVELS.length - 1) {
      return;
    }

    console[method](`[${this.name}] ${message}`);
  }
}
