// The members of sip.js this SDK goes by and the type declarations keep to
// themselves. A version that renames one fails here, and at run time with an
// error that says so, rather than in some registration or call.

import { describe, expect, it } from 'vitest';
import { Core, Registerer, Session, UserAgent } from 'sip.js';
import { ErrorCode } from '../src/errors.js';
import { TokenDigestAuthentication, installTokenAuthentication, requireMembers } from '../src/sip/auth.js';

const makeAgent = (): UserAgent => new UserAgent({ transportOptions: { server: 'wss://edge.test' } });
const credentials = { identity: 'alice', domain: 'client.vml.voice.tel', token: 'token' };

describe('the private members of sip.js', () => {
  it('are there: the state of a registerer and its request', () => {
    const registerer = new Registerer(makeAgent()) as unknown as {
      waiting: unknown;
      waitingChange: { addListener: unknown; removeListener: unknown };
      request: { headers: unknown };
    };

    expect(registerer.waiting).toBe(false);
    expect(registerer.waitingChange.addListener).toBeTypeOf('function');
    expect(registerer.waitingChange.removeListener).toBeTypeOf('function');
    expect(registerer.request.headers).toBeTypeOf('object');
  });

  it('are there: what answers an offer in a session', () => {
    expect((Session.prototype as unknown as { onInviteRequest: unknown }).onInviteRequest).toBeTypeOf('function');
  });

  it('are there: the credentials of a digest, and what makes one', () => {
    const agent = makeAgent();
    const { configuration } = agent.userAgentCore;
    const digest = configuration.authenticationFactory();

    expect(digest).toBeInstanceOf(Core.DigestAuthentication);
    expect(() => new TokenDigestAuthentication(digest!, credentials)).not.toThrow();
    installTokenAuthentication(agent, () => credentials);
    expect(configuration.authenticationFactory()).toBeInstanceOf(TokenDigestAuthentication);
  });

  it('are named in the error when one is missing', () => {
    expect(() => requireMembers('Registerer', { waiting: false }, ['waiting', 'waitingChange', 'request'])).toThrow(
      expect.objectContaining({
        code: ErrorCode.TransportError,
        message: expect.stringContaining('0.21.2 is needed. Registerer has no waitingChange, request.') as unknown,
      }) as Error,
    );
  });
});
