// The names of the device's own domain. A device that registers on the alias
// its token names is told the real name with the 200, so one domain has two
// names, and which of them is known depends on when one asks.

/** Keeps one name for the device's domain for as long as it is that domain. */
export class OwnDomain {
  /** What the platform called the domain the device was in first. */
  private first: string | undefined;
  private answered = false;
  private current: string | undefined;

  /** The name the registrar gave with its last answer, when it gave one. */
  get named(): string | undefined {
    return this.current;
  }

  /** The registrar answered, and named the domain or did not. */
  registered(named: string | undefined): void {
    this.answered = true;
    this.current = named;
    this.first ??= named;
  }

  /** Another identity takes the device: its domain is not known until it is registered. */
  left(asked: string): void {
    if (this.answered) {
      // Never named otherwise, so what was asked for is its name.
      this.first ??= asked;
    }
    this.answered = false;
    this.current = undefined;
  }

  /**
   * The name that stands for the domain: the one registered on, whatever the
   * platform calls it, until the platform names a different one than at first.
   */
  lasting(asked: string): string {
    return this.current === undefined || this.current === this.first ? asked : this.current;
  }
}
