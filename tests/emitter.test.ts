import { describe, expect, it, vi } from 'vitest';
import { Emitter } from '../src/emitter';

interface TestEvents {
  ping: (value: number) => void;
  pong: () => void;
}

function create(): Emitter<TestEvents> & { seen: string[] } {
  const seen: string[] = [];

  return Object.assign(new Emitter<TestEvents>(), { seen });
}

describe('Emitter', () => {
  it.each([
    ['once', 'on', 1],
    ['on', 'once', 2],
    ['on', 'prependOnceListener', 1],
    ['once', 'prependListener', 2],
  ] as const)('removes the last match after %s and %s', (first, second, expected) => {
    const emitter = create();
    const listener = vi.fn();
    emitter[first]('ping', listener);
    emitter[second]('ping', listener);
    emitter.off('ping', listener);
    emitter.emit('ping', 1);
    emitter.emit('ping', 2);
    expect(listener).toHaveBeenCalledTimes(expected);
  });

  it('runs the listeners of an event in the order they were added', () => {
    const emitter = create();
    const order: string[] = [];

    emitter.on('ping', () => order.push('first'));
    emitter.on('ping', () => order.push('second'));
    emitter.emit('ping', 1);

    expect(order).toEqual(['first', 'second']);
  });

  it('passes the arguments of the event to each listener', () => {
    const emitter = create();
    const values: number[] = [];

    emitter.on('ping', (value) => values.push(value));
    emitter.emit('ping', 42);

    expect(values).toEqual([42]);
  });

  it('reports whether a listener ran', () => {
    const emitter = create();

    expect(emitter.emit('ping', 1)).toBe(false);

    emitter.on('ping', () => undefined);

    expect(emitter.emit('ping', 1)).toBe(true);
  });

  it('leaves an event it does not raise alone: only its own events are raised', () => {
    const emitter = create();
    const seen: string[] = [];

    emitter.on('ping', () => seen.push('ping'));
    emitter.on('pong', () => seen.push('pong'));
    emitter.emit('pong');

    expect(seen).toEqual(['pong']);
  });

  it('runs a once-listener the first time only', () => {
    const emitter = create();
    let runs = 0;

    emitter.once('ping', () => {
      runs += 1;
    });
    emitter.emit('ping', 1);
    emitter.emit('ping', 2);

    expect(runs).toBe(1);
  });

  it('removes a once-listener before it runs, so that it cannot be re-entered', () => {
    const emitter = create();
    let runs = 0;

    emitter.once('ping', () => {
      runs += 1;
      emitter.emit('ping', 2);
    });
    emitter.emit('ping', 1);

    expect(runs).toBe(1);
  });

  it('removes a once-listener by the listener it stands for', () => {
    const emitter = create();
    let runs = 0;
    const listener = (): void => {
      runs += 1;
    };

    emitter.once('ping', listener);
    emitter.off('ping', listener);
    emitter.emit('ping', 1);

    expect(runs).toBe(0);
  });

  it('lists a once-listener by the listener it stands for, and raw by its wrapper', () => {
    const emitter = create();
    const listener = (): void => undefined;

    emitter.once('ping', listener);

    expect(emitter.listeners('ping')).toEqual([listener]);
    expect(emitter.rawListeners('ping')[0]).not.toBe(listener);
    expect(emitter.listenerCount('ping')).toBe(1);
  });

  it('runs a prepended listener before the ones already there', () => {
    const emitter = create();
    const order: string[] = [];

    emitter.on('ping', () => order.push('added first'));
    emitter.prependListener('ping', () => order.push('prepended'));
    emitter.emit('ping', 1);

    expect(order).toEqual(['prepended', 'added first']);
  });

  it('runs a prepended once-listener first, once', () => {
    const emitter = create();
    const order: string[] = [];

    emitter.on('ping', () => order.push('later'));
    emitter.prependOnceListener('ping', () => order.push('first'));
    emitter.emit('ping', 1);
    emitter.emit('ping', 2);

    expect(order).toEqual(['first', 'later', 'later']);
  });

  it('removes one listener, leaving the others', () => {
    const emitter = create();
    const runs: string[] = [];
    const a = (): void => {
      runs.push('a');
    };
    const b = (): void => {
      runs.push('b');
    };

    emitter.on('ping', a);
    emitter.on('ping', b);
    emitter.off('ping', a);
    emitter.emit('ping', 1);

    expect(runs).toEqual(['b']);
  });

  it('removes one listener of several that are the same', () => {
    const emitter = create();
    let runs = 0;
    const listener = (): void => {
      runs += 1;
    };

    emitter.on('ping', listener);
    emitter.on('ping', listener);
    emitter.off('ping', listener);
    emitter.emit('ping', 1);

    expect(runs).toBe(1);
  });

  it('is unchanged by removing a listener it does not have', () => {
    const emitter = create();

    expect(() => emitter.off('ping', () => undefined)).not.toThrow();
    expect(emitter.off('pong', () => undefined)).toBe(emitter);
  });

  it('removes every listener of one event, or of all events', () => {
    const one = create();
    let runs = 0;

    one.on('ping', () => {
      runs += 1;
    });
    one.on('pong', () => {
      runs += 1;
    });
    one.removeAllListeners('ping');
    one.emit('ping', 1);
    one.emit('pong');
    expect(runs).toBe(1);

    one.removeAllListeners();
    one.emit('pong');
    expect(runs).toBe(1);
    expect(one.eventNames()).toEqual([]);
  });

  it('names the events that have a listener', () => {
    const emitter = create();

    expect(emitter.eventNames()).toEqual([]);

    emitter.on('pong', () => undefined);

    expect(emitter.eventNames()).toEqual(['pong']);
  });

  it('forgets an event once its last listener is gone', () => {
    const emitter = create();
    const listener = (): void => undefined;

    emitter.on('ping', listener);
    emitter.off('ping', listener);

    expect(emitter.eventNames()).toEqual([]);
    expect(emitter.listenerCount('ping')).toBe(0);
  });

  it('does not let a listener added while an event is raised run for it', () => {
    const emitter = create();
    const order: string[] = [];

    emitter.on('ping', () => {
      order.push('one');
      emitter.on('ping', () => order.push('late'));
    });
    emitter.emit('ping', 1);

    expect(order).toEqual(['one']);
  });

  it('runs the other listeners when one throws, and reports the exception as uncaught', () => {
    const reported = vi.fn();
    vi.stubGlobal('reportError', reported);

    try {
      const emitter = create();
      const order: string[] = [];
      const failure = new Error('a listener failed');

      emitter.once('ping', () => {
        throw failure;
      });
      emitter.on('ping', () => order.push('after'));

      expect(emitter.emit('ping', 1)).toBe(true);
      expect(order).toEqual(['after']);
      expect(reported.mock.calls).toEqual([[failure]]);
      expect(emitter.listenerCount('ping')).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('throws the exception of a listener in a microtask of its own where there is no reportError', () => {
    vi.stubGlobal('reportError', undefined);
    const queued: Array<() => void> = [];
    vi.stubGlobal('queueMicrotask', (task: () => void) => queued.push(task));

    try {
      const emitter = create();
      emitter.on('ping', () => {
        throw new Error('a listener failed');
      });

      expect(() => emitter.emit('ping', 1)).not.toThrow();
      expect(queued).toHaveLength(1);
      expect(queued[0]).toThrow('a listener failed');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still runs the listeners after one that removed itself', () => {
    const emitter = create();
    const order: string[] = [];
    const self = (): void => {
      order.push('self');
      emitter.off('ping', self);
    };

    emitter.on('ping', self);
    emitter.on('ping', () => order.push('after'));
    emitter.emit('ping', 1);

    expect(order).toEqual(['self', 'after']);
  });

  it('refuses a listener that is not a function', () => {
    const emitter = create();

    expect(() => emitter.on('ping', undefined as never)).toThrow(TypeError);
    expect(() => emitter.once('ping', null as never)).toThrow(TypeError);
  });

  it('has addListener and removeListener as aliases of on and off', () => {
    const emitter = create();
    let runs = 0;
    const listener = (): void => {
      runs += 1;
    };

    emitter.addListener('ping', listener);
    emitter.emit('ping', 1);
    emitter.removeListener('ping', listener);
    emitter.emit('ping', 1);

    expect(runs).toBe(1);
  });

  it('returns itself from the methods that add and remove, so that they chain', () => {
    const emitter = create();
    const listener = (): void => undefined;

    expect(emitter.on('ping', listener)).toBe(emitter);
    expect(emitter.off('ping', listener)).toBe(emitter);
    expect(emitter.once('ping', listener)).toBe(emitter);
    expect(emitter.removeAllListeners()).toBe(emitter);
    expect(emitter.setMaxListeners(5)).toBe(emitter);
  });

  it('takes ten listeners for an event by default, and says so beyond, once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const emitter = create();

      for (let i = 0; i < 10; i += 1) {
        emitter.on('ping', () => undefined);
      }

      expect(warn).not.toHaveBeenCalled();

      emitter.on('ping', () => undefined);
      emitter.on('ping', () => undefined);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('11 listeners added to event "ping"');
    } finally {
      warn.mockRestore();
    }
  });

  it('takes the limit from the instance, then from the subclass, then from Emitter', () => {
    class First extends Emitter<TestEvents> {
      static override defaultMaxListeners = 3;
    }

    expect(create().getMaxListeners()).toBe(10);
    expect(new First().getMaxListeners()).toBe(3);

    const emitter = create();
    emitter.setMaxListeners(0);

    expect(emitter.getMaxListeners()).toBe(0);
  });

  it('does not warn once the limit is turned off', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const emitter = create();
      emitter.setMaxListeners(0);

      for (let i = 0; i < 20; i += 1) {
        emitter.on('ping', () => undefined);
      }

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
