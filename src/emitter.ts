// The event emitter behind Device and Call.
//
// The events an object raises are a closed set, declared as a map from
// event name to listener: a listener for an event the object never raises,
// a misspelt one included, does not compile. That is the one difference
// from the EventEmitter interface 's Device and Call present, whose
// methods this follows (on, off, once, addListener, removeListener,
// removeAllListeners, prependListener, prependOnceListener, emit,
// eventNames, listeners, rawListeners, listenerCount, getMaxListeners,
// setMaxListeners).
//
// The semantics are Node's but for one: listeners run in the order they
// were added, a once-listener is removed before it runs, and
// removeListener matches the original listener of a once-listener. An
// exception a listener throws does not reach the caller of emit, which here
// is nearly always the SDK in the middle of a change of state: the other
// listeners run, the change is completed, and the exception is reported as
// one that nothing caught, so that the console and window.onerror have it.

/**
 * A listener: a function called with the arguments of its event.
 */
type AnyListener = (...args: never[]) => unknown;

/**
 * The events an emitter raises, each event name mapped to its listener.
 *
 * An interface that lists its events needs nothing else: its own members
 * are its events, and an event it does not list is not one of its events.
 * This alias is for an object type in a type position, where the same
 * shape is wanted by hand.
 */
export type EventMap = Record<string, AnyListener>;

type Listener = AnyListener;

// A once-listener is wrapped, and keeps the listener it stands for so that
// removeListener can be given the original.
interface OnceListener extends Listener {
  listener: Listener;
}

function isOnce(listener: Listener): listener is OnceListener {
  return 'listener' in listener;
}

function isListener(value: unknown): value is Listener {
  return typeof value === 'function';
}

// Hands an exception to whatever the platform does with one that nothing
// caught. Where there is no reportError, a microtask of its own throws it.
function reportUncaught(error: unknown): void {
  const { reportError } = globalThis as { reportError?: (error: unknown) => void };
  if (typeof reportError === 'function') {
    reportError(error);
    return;
  }

  queueMicrotask(() => {
    throw error;
  });
}

export class Emitter<Events extends { [K in keyof Events]: AnyListener }> {
  /**
   * The most listeners an instance takes for one event before it says so.
   * A subclass can set its own, as in `Device.defaultMaxListeners = 20`.
   */
  static defaultMaxListeners = 10;

  private readonly registry = new Map<keyof Events, Listener[]>();
  private readonly warned = new Set<keyof Events>();
  private limit: number;

  constructor() {
    const ctor = new.target as typeof Emitter;
    this.limit = ctor.defaultMaxListeners;
  }

  /**
   * Adds listener for event, to run after the ones already there.
   */
  on<K extends keyof Events>(event: K, listener: Events[K]): this {
    this.add(event, listener as Listener, false);

    return this;
  }

  /**
   * Adds listener for event, to run once.
   */
  once<K extends keyof Events>(event: K, listener: Events[K]): this {
    this.addOnce(event, listener as Listener, false);

    return this;
  }

  /**
   * Adds listener for event, to run before the ones already there.
   */
  prependListener<K extends keyof Events>(event: K, listener: Events[K]): this {
    this.add(event, listener as Listener, true);

    return this;
  }

  /**
   * Adds listener for event, to run once and before the ones already there.
   */
  prependOnceListener<K extends keyof Events>(event: K, listener: Events[K]): this {
    this.addOnce(event, listener as Listener, true);

    return this;
  }

  /**
   * Removes one listener for event: the last that is listener, or that
   * stands for it as a once-listener.
   */
  off<K extends keyof Events>(event: K, listener: Events[K]): this {
    this.remove(event, listener as Listener);

    return this;
  }

  /**
   * Removes every listener: for event when it is given, for all events
   * otherwise.
   */
  removeAllListeners(event?: keyof Events): this {
    if (event === undefined) {
      this.registry.clear();
    } else {
      this.registry.delete(event);
    }

    return this;
  }

  /**
   * Raises event with args, and reports whether any listener ran. A
   * listener that throws stops neither the others nor the caller: its
   * exception is reported as an uncaught one.
   */
  emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): boolean {
    const list = this.list(event, false);
    const snapshot = [...list];

    for (const listener of snapshot) {
      if (isOnce(listener)) {
        this.remove(event, listener);
      }

      try {
        (listener as (...args: unknown[]) => unknown)(...args);
      } catch (error) {
        reportUncaught(error);
      }
    }

    return snapshot.length > 0;
  }

  /**
   * The listeners for event, a once-listener by the listener it stands for.
   */
  listeners<K extends keyof Events>(event: K): Array<Events[K]> {
    return this.list(event, false).map((listener) => (isOnce(listener) ? listener.listener : listener)) as Array<Events[K]>;
  }

  /**
   * The listeners for event as registered, a once-listener by its wrapper.
   */
  rawListeners<K extends keyof Events>(event: K): Array<Events[K]> {
    return [...this.list(event, false)] as Array<Events[K]>;
  }

  /**
   * How many listeners event has, once-listeners included.
   */
  listenerCount(event: keyof Events): number {
    return this.list(event, false).length;
  }

  /**
   * The events that have a listener.
   */
  eventNames(): Array<keyof Events> {
    return [...this.registry.keys()];
  }

  /**
   * The most listeners an instance takes for one event before it says so.
   */
  getMaxListeners(): number {
    return this.limit;
  }

  /**
   * Sets the most listeners an instance takes for one event before it says
   * so. Zero turns the notice off.
   */
  setMaxListeners(limit: number): this {
    this.limit = limit;

    return this;
  }

  // Aliases of on and off, as an EventEmitter has them.
  addListener<K extends keyof Events>(event: K, listener: Events[K]): this {
    return this.on(event, listener);
  }

  removeListener<K extends keyof Events>(event: K, listener: Events[K]): this {
    return this.off(event, listener);
  }

  // Wraps listener so that it runs once and then removes itself, and adds
  // the wrapper. The listener is checked before it is wrapped: a wrapper is
  // a function whatever it wraps, and a listener that is not a function
  // must be refused here rather than fail when the event is raised.
  private addOnce(event: keyof Events, original: Listener, front: boolean): void {
    if (!isListener(original)) {
      throw new TypeError('listener must be a function');
    }

    const wrapper = ((...args: never[]) => {
      this.remove(event, wrapper);
      original(...args);
    }) as OnceListener;

    wrapper.listener = original;
    this.add(event, wrapper, front);
  }

  private add(event: keyof Events, listener: Listener, front: boolean): void {
    if (!isListener(listener)) {
      throw new TypeError('listener must be a function');
    }

    const list = this.list(event, true);

    if (front) {
      list.unshift(listener);
    } else {
      list.push(listener);
    }

    // Said once per event, as Node does: more listeners than the limit is
    // nearly always a listener added and never removed.
    if (this.limit > 0 && list.length > this.limit && !this.warned.has(event)) {
      this.warned.add(event);
      console.warn(
        `Possible memory leak: ${list.length} listeners added to event "${String(event)}". Use setMaxListeners() to increase the limit.`,
      );
    }
  }

  private remove(event: keyof Events, listener: Listener): void {
    const list = this.registry.get(event);
    if (!list) {
      return;
    }

    for (let index = list.length - 1; index >= 0; index--) {
      const other = list[index];
      if (other === listener || (isOnce(other) && other.listener === listener)) {
        list.splice(index, 1);
        break;
      }
    }

    if (list.length === 0) {
      this.registry.delete(event);
    }
  }

  private list(event: keyof Events, create: boolean): Listener[] {
    let list = this.registry.get(event);

    if (!list && create) {
      list = [];
      this.registry.set(event, list);
    }

    return list ?? [];
  }
}
