import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRegistrar, parseDigestHeader } from './helpers/fake-registrar.js';

const DOMAIN = 'example.vml.voice.tel';
const TOKEN_ALICE = 'eyJhbGciOiJub25lIn0.eyJncmFudHMiOnsiaWRlbnRpdHkiOiJhbGljZSJ9fQ.';
const TOKEN_BOB = 'eyJhbGciOiJub25lIn0.eyJncmFudHMiOnsiaWRlbnRpdHkiOiJib2IifX0.';

// MD5 implements SIP Digest (RFC 3261 §22, RFC 2617) against the platform edge, which challenges with MD5; the "password" is a per-request access token, never stored.
function md5(input: string): string {
  return createHash('md5').update(input).digest('hex');
}

/** Builds the Authorization header a client would send for a challenge. */
function authorization(challenge: string, username: string, token: string): string {
  const realm = /realm="([^"]+)"/.exec(challenge)?.[1] ?? '';
  const nonce = /nonce="([^"]+)"/.exec(challenge)?.[1] ?? '';
  const uri = `sip:${DOMAIN}`;
  const method = 'REGISTER';
  const cnonce = '0a4f113b';
  const nc = '00000001';
  const ha1 = md5(`${username}:${realm}:${token}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);

  return [
    'Digest',
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    'algorithm=MD5',
    'qop=auth',
    `nc=${nc}`,
    `cnonce="${cnonce}"`,
    `token="${token}"`,
  ].join(', ');
}

const REGISTER = (extra: string[] = []) =>
  [
    `REGISTER sip:${DOMAIN} SIP/2.0`,
    `Via: SIP/2.0/WSS ${DOMAIN};branch=z9hG4bK1`,
    'Max-Forwards: 70',
    `To: <sip:alice@${DOMAIN}>`,
    `From: <sip:alice@${DOMAIN}>;tag=t1`,
    'Call-ID: r1',
    'CSeq: 1 REGISTER',
    `Contact: <sip:alice@client.invalid;transport=ws>`,
    ...extra,
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n');

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
}

describe('the fake registrar is faithful', () => {
  const rigs: { registrar: FakeRegistrar; responses: string[]; send: (raw: string) => void }[] = [];

  afterEach(() => {
    rigs.splice(0);
  });

  function makeRig(): { registrar: FakeRegistrar; responses: string[]; send: (raw: string) => void } {
    const registrar = new FakeRegistrar(DOMAIN);
    const responses: string[] = [];
    const TransportCtor = registrar.transportConstructor();
    const transport = new (TransportCtor as unknown as new () => { onMessage: ((raw: string) => void) | undefined; connect: () => Promise<void> })();
    transport.onMessage = (raw) => responses.push(raw);
    void transport.connect();
    const rig = {
      registrar,
      responses,
      send: (raw: string) => registrar.handleClientMessage(raw),
    };
    rigs.push(rig);
    return rig;
  }

  async function challenge(rig: ReturnType<typeof makeRig>): Promise<string> {
    rig.send(REGISTER());
    await flush();
    const challenge = rig.responses.at(-1) ?? '';
    expect(challenge.startsWith('SIP/2.0 401')).toBe(true);
    return challenge;
  }

  it('challenges every REGISTER with a fresh nonce', async () => {
    const rig = makeRig();
    const first = await challenge(rig);
    const second = await challenge(rig);

    expect(/nonce="([^"]+)"/.exec(first)?.[1]).not.toBe(/nonce="([^"]+)"/.exec(second)?.[1]);
  });

  it('challenges a response that reuses a consumed nonce', async () => {
    const rig = makeRig();
    const first = await challenge(rig);
    const auth = authorization(first, 'alice', TOKEN_ALICE);

    rig.send(REGISTER([`Authorization: ${auth}`]));
    await flush();
    expect(rig.responses.at(-1)).toMatch(/^SIP\/2\.0 200/);

    rig.send(REGISTER([`Authorization: ${auth}`]));
    await flush();
    expect(rig.responses.at(-1)).toMatch(/^SIP\/2\.0 401/);
    expect(/nonce="([^"]+)"/.exec(first)?.[1]).not.toBe(/nonce="([^"]+)"/.exec(rig.responses.at(-1) ?? '')?.[1]);
  });

  it('refuses a REGISTER whose digest speaks for another identity', async () => {
    const rig = makeRig();
    const challengeResponse = await challenge(rig);
    const auth = authorization(challengeResponse, 'bob', TOKEN_BOB);

    rig.send(REGISTER([`Authorization: ${auth}`]));
    await flush();

    const last = rig.responses.at(-1) ?? '';
    expect(last).toMatch(/^SIP\/2\.0 403/);
    expect(last).toContain('X-Twilio-Error: 31201');
    expect(parseDigestHeader(auth).username).toBe('bob');
  });

  it('accepts a REGISTER whose digest speaks for its own user', async () => {
    const rig = makeRig();
    const challengeResponse = await challenge(rig);

    rig.send(REGISTER([`Authorization: ${authorization(challengeResponse, 'alice', TOKEN_ALICE)}`]));
    await flush();

    expect(rig.responses.at(-1)).toMatch(/^SIP\/2\.0 200/);
  });

  it('answers BYE for a dialog it never saw with 481', async () => {
    const rig = makeRig();
    rig.send(
      [
        `BYE sip:alice@${DOMAIN} SIP/2.0`,
        `Via: SIP/2.0/WSS ${DOMAIN};branch=z9hG4bKbye1`,
        'Max-Forwards: 70',
        `To: <sip:edge@${DOMAIN}>;tag=e1`,
        `From: <sip:alice@${DOMAIN}>;tag=a1`,
        'Call-ID: unknown-dialog',
        'CSeq: 101 BYE',
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n'),
    );
    await flush();

    expect(rig.responses.at(-1)).toMatch(/^SIP\/2\.0 481/);
  });

  it.each([
    ['INFO', 'INFO sip:alice@example.vml.voice.tel SIP/2.0'],
    ['MESSAGE', 'MESSAGE sip:alice@example.vml.voice.tel SIP/2.0'],
  ])('answers %s for a dialog it never saw with 481', async (method, startLine) => {
    const rig = makeRig();
    rig.send(
      [
        startLine,
        `Via: SIP/2.0/WSS ${DOMAIN};branch=z9hG4bKx1`,
        'Max-Forwards: 70',
        `To: <sip:edge@${DOMAIN}>;tag=e1`,
        `From: <sip:alice@${DOMAIN}>;tag=a1`,
        'Call-ID: unknown-dialog',
        `CSeq: 101 ${method}`,
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n'),
    );
    await flush();

    expect(rig.responses.at(-1)).toMatch(/^SIP\/2\.0 481/);
  });
});
