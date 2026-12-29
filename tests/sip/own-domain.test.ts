import { describe, expect, it } from 'vitest';
import { OwnDomain } from '../../src/sip/own-domain.js';

const ASKED = 'alias.vml.voice.tel';
const REAL = 'acme.vml.voice.tel';
const OTHER = 'other.vml.voice.tel';

describe('the lasting name of the device\'s domain', () => {
  it('is the one registered on, whatever the platform calls the domain, for every identity in it', () => {
    const domain = new OwnDomain();
    expect(domain.lasting(ASKED)).toBe(ASKED);
    for (let identity = 0; identity < 2; identity += 1) {
      domain.registered(REAL);
      expect([domain.named, domain.lasting(ASKED)]).toEqual([REAL, ASKED]);
      // A refresh that does not name it.
      domain.registered(undefined);
      expect([domain.named, domain.lasting(ASKED)]).toEqual([undefined, ASKED]);
      domain.left(ASKED);
      expect([domain.named, domain.lasting(ASKED)]).toEqual([undefined, ASKED]);
    }
  });

  it('is another once the platform names a different domain, and the first again when the device is back', () => {
    const domain = new OwnDomain();
    domain.registered(REAL);
    domain.left(ASKED);
    domain.registered(OTHER);
    expect(domain.lasting(ASKED)).toBe(OTHER);
    domain.left(ASKED);
    domain.registered(REAL);
    expect(domain.lasting(ASKED)).toBe(ASKED);
  });

  it('is another when the first identity was registered on the domain itself, and the next is elsewhere', () => {
    const domain = new OwnDomain();
    domain.registered(undefined);
    domain.left(ASKED);
    domain.registered(OTHER);
    expect(domain.lasting(ASKED)).toBe(OTHER);
  });

  it('is not settled by an identity that never registered', () => {
    const domain = new OwnDomain();
    domain.left(ASKED);
    domain.registered(REAL);
    expect(domain.lasting(ASKED)).toBe(ASKED);
  });
});
