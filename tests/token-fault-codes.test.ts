import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { mapSipResponseError } from '../src/sip/auth.js';
import { RegistrationPolicy } from '../src/sip/registration-policy.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

afterEach(() => {
  vi.useRealTimers();
});

describe(' Voice SDK token fault codes', () => {
  it('maps 20101 with the exact AccessTokenInvalid code, name, and message', () => {
    expect(mapSipResponseError(403, 'Forbidden', '20101')).toMatchObject({
      code: 20101,
      name: 'AccessTokenInvalid',
      message: 'AccessTokenInvalid (20101): Twilio was unable to validate your Access Token',
    });
  });

  it('maps 20104 with the exact AccessTokenExpired code, name, and message', () => {
    expect(mapSipResponseError(403, 'Forbidden', '20104')).toMatchObject({
      code: 20104,
      name: 'AccessTokenExpired',
      message:
        'AccessTokenExpired (20104): The Access Token provided to the Twilio API has expired, the expiration time specified in the token was invalid, or the expiration time specified was too far in the future',
    });
  });

  it('pauses registration on 20104 and not on 20101', () => {
    const expired = new RegistrationPolicy();
    expired.rejected(403, 20104);
    expect(expired.paused).toBe(true);

    const invalid = new RegistrationPolicy();
    invalid.rejected(403, 20101);
    expect(invalid.paused).toBe(false);
  });

  it('uses 20104 for a locally expired token too', () => {
    const policy = new RegistrationPolicy();
    const expiredToken = tokenExpiringAt(Math.floor(Date.now() / 1000) - 1);
    expect(() => policy.check(expiredToken)).toThrowError(/20104/);
  });

  it('does not leave tokenWillExpire firing after 20104', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 60_000), { transport });
    const events: string[] = [];
    device.on('tokenWillExpire', () => events.push('tokenWillExpire'));
    await device.register();

    transport.refuse(20104);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(events).toEqual([]);
    device.destroy();
  });
});

describe('existing 31205 behavior remains supported', () => {
  it('still stops reconnects and expiry notices for 31205', () => {
    const policy = new RegistrationPolicy();
    policy.rejected(403, ErrorCode.AccessTokenExpired);
    expect(policy.paused).toBe(true);
  });
});
