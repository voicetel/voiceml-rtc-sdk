// The emitter of Device and Call beside the one 's SDK 2.19.2 is built
// on, the `events` package. Each scenario runs on both and leaves a trace.

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { PublicEmitter } from '../src/emitter.js';

const require = createRequire(import.meta.url);

interface Common {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  prependListener(event: string, listener: (...args: unknown[]) => void): unknown;
  prependOnceListener(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
  emit(event: string, ...args: unknown[]): boolean;
  listenerCount(event: string): number;
}

// The trailing slash asks for the package, and not for Node's own module.
const { EventEmitter } = require('events/') as { EventEmitter: new () => Common };
const { version } = require('events/package.json') as { version: string };

type Trace = (entry: unknown) => void;

const boom = (trace: Trace, name: string) => (): never => {
  trace(name);
  throw new Error(`${name} threw`);
};

const scenarios: Record<string, (emitter: Common, trace: Trace) => void> = {
  'a listener that throws stops those after it, and no others': (emitter, trace) => {
    emitter.on('ping', () => trace('first'));
    emitter.on('ping', boom(trace, 'second'));
    emitter.on('ping', () => trace('third'));
    emitter.emit('ping');
  },
  'a once-listener that throws is gone': (emitter, trace) => {
    emitter.once('ping', boom(trace, 'once'));
    try {
      emitter.emit('ping');
    } catch (error) {
      trace((error as Error).message);
    }
    trace(emitter.emit('ping'));
    trace(emitter.listenerCount('ping'));
  },
  'a once-listener that comes after one that throws stays': (emitter, trace) => {
    const thrower = boom(trace, 'thrower');
    emitter.on('ping', thrower);
    emitter.once('ping', () => trace('once'));
    try {
      emitter.emit('ping');
    } catch (error) {
      trace((error as Error).message);
    }
    emitter.off('ping', thrower);
    trace(emitter.emit('ping'));
    trace(emitter.emit('ping'));
  },
  'a once-listener runs once when it raises its own event': (emitter, trace) => {
    emitter.on('ping', (depth) => {
      trace(`on ${String(depth)}`);
      if (depth === 0) emitter.emit('ping', 1);
    });
    emitter.once('ping', (depth) => trace(`once ${String(depth)}`));
    emitter.emit('ping', 0);
  },
  'a listener removed while the event is raised still runs for it': (emitter, trace) => {
    const last = (): void => trace('last');
    emitter.on('ping', () => emitter.off('ping', last));
    emitter.on('ping', last);
    emitter.emit('ping');
    emitter.emit('ping');
  },
  'all listeners removed while the event is raised still run for it': (emitter, trace) => {
    emitter.on('ping', () => emitter.removeAllListeners());
    emitter.on('ping', () => trace('after'));
    trace(emitter.emit('ping'));
    trace(emitter.emit('ping'));
  },
  'off takes a once-listener by the original, and the last of several': (emitter, trace) => {
    const same = (): void => trace('same');
    emitter.on('ping', same);
    emitter.on('ping', () => trace('between'));
    emitter.once('ping', same);
    emitter.off('ping', same);
    emitter.emit('ping');
    emitter.off('ping', same);
    emitter.emit('ping');
  },
  'prepended listeners run first': (emitter, trace) => {
    emitter.on('ping', () => trace('on'));
    emitter.prependListener('ping', () => trace('prepended'));
    emitter.prependOnceListener('ping', () => trace('prepended once'));
    emitter.emit('ping');
    emitter.emit('ping');
  },
  'a listener has the emitter as this, and the arguments': (emitter, trace) => {
    const listener = function (this: unknown, ...args: unknown[]): void {
      trace([this === emitter, args]);
    };
    emitter.on('ping', listener);
    emitter.once('ping', listener);
    emitter.emit('ping', 1, 'two');
  },
  'an error nobody listens for is thrown': (emitter) => {
    emitter.emit('error', new TypeError('unheard'));
  },
  'an error that is none is wrapped': (emitter) => {
    emitter.emit('error', { message: 'only a message' });
  },
  'an error event with nothing is thrown as well': (emitter) => {
    emitter.emit('error');
  },
  'an error that is heard is not thrown': (emitter, trace) => {
    emitter.on('error', (error) => trace((error as Error).message));
    trace(emitter.emit('error', new Error('heard')));
  },
  'an event nobody listens for is no fault': (emitter, trace) => {
    trace(emitter.emit('ping'));
  },
};

/** What a scenario left, and what it threw, as far as it can be compared. */
function run(emitter: Common, scenario: (emitter: Common, trace: Trace) => void): unknown[] {
  const entries: unknown[] = [];
  try {
    scenario(emitter, (entry) => entries.push(entry));
  } catch (error) {
    const { name, message, context } = error as Error & { context?: unknown };
    entries.push({ name, message, context });
  }
  return entries;
}

describe('PublicEmitter beside events 3.3.0', () => {
  it('is compared with the version \'s SDK asks for', () => {
    expect(version).toBe('3.3.0');
  });

  it.each(Object.entries(scenarios))('%s', (_, scenario) => {
    const reference = run(new EventEmitter(), scenario);
    const ours = run(new PublicEmitter<Record<string, () => void>>() as unknown as Common, scenario);

    expect(reference.length).toBeGreaterThan(0);
    expect(ours).toEqual(reference);
  });
});
