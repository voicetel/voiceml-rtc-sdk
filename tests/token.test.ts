import { describe, expect, it } from 'vitest';
import { decodeToken, tokenLifetimeLeft } from '../src/token';
import { tokenExpiringAt } from './helpers/fake-transport';

function tokenWithPayload(payload: string): string {
  const part = (value: string): string => Buffer.from(value).toString('base64url');

  return `${part('{"alg":"HS256","typ":"JWT","cty":"twilio-fpa;v=1"}')}.${part(payload)}.signature`;
}

describe('decodeToken', () => {
  it('reads the claims of a token', () => {
    const claims = decodeToken(tokenExpiringAt(1_800_000_000, 'alice'));

    expect(claims).toEqual({
      iss: 'SK22222222222222222222222222222222',
      sub: 'AC11111111111111111111111111111111',
      exp: 1_800_000_000,
      grants: { identity: 'alice', voice: { incoming: { allow: true } } },
    });
  });

  it('reads a token whose payload was padded, or encoded with the standard alphabet', () => {
    const padded = Buffer.from('{"exp":5,"grants":{"identity":"bob"}}').toString('base64');

    expect(decodeToken(`header.${padded}.signature`)).toEqual({ exp: 5, grants: { identity: 'bob' } });
  });

  it('keeps an identity that is not plain ASCII', () => {
    const payload = Buffer.from(JSON.stringify({ grants: { identity: 'ünïcödé' } })).toString('base64url');

    expect(decodeToken(`h.${payload}.s`)?.grants?.identity).toBe('ünïcödé');
  });

  it('reads nothing into a token that is not one', () => {
    expect(decodeToken('')).toBeNull();
    expect(decodeToken('not-a-token')).toBeNull();
    expect(decodeToken('a.b')).toBeNull();
    expect(decodeToken(tokenWithPayload('not json'))).toBeNull();
    expect(decodeToken(tokenWithPayload('[1,2,3]'))).toEqual([1, 2, 3]);
    expect(decodeToken(`h.$$$$.s`)).toBeNull();
  });

  it('does not trust the signature: a token with any signature reads the same', () => {
    const real = tokenExpiringAt(1_800_000_000);

    expect(decodeToken(`${real.slice(0, -9)}forged`)).toEqual(decodeToken(real));
  });
});

describe('tokenLifetimeLeft', () => {
  const exp = 1_800_000_000;

  it('is the time to expiry, in milliseconds', () => {
    expect(tokenLifetimeLeft(tokenExpiringAt(exp), (exp - 60) * 1000)).toBe(60_000);
  });

  it('is negative once the token has expired', () => {
    expect(tokenLifetimeLeft(tokenExpiringAt(exp), (exp + 1) * 1000)).toBe(-1000);
  });

  it('is nothing for a token that does not say when it expires', () => {
    expect(tokenLifetimeLeft('not-a-token', 0)).toBeNull();
    expect(tokenLifetimeLeft(tokenWithPayload('{"grants":{"identity":"alice"}}'), 0)).toBeNull();
  });
});
