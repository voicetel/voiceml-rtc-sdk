import { describe, expect, it, vi } from 'vitest';
import { Core } from 'sip.js';
import { ErrorCode } from '../src/errors.js';
import {
  mapRegisterResponseError,
  mapSipResponseError,
  resolveTokenCredentials,
  TokenDigestAuthentication,
} from '../src/sip/auth.js';
import { createCodecModifier, DEFAULT_CODEC_PREFERENCES } from '../src/sip/codecs.js';
import { encodeParamHeaders, extractCustomParameters } from '../src/sip/sip-call.js';
import { parseDigestHeader, SAMPLE_OFFER_SDP, verifyDigest } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

describe('createCodecModifier()', () => {
  it('puts the default preference, PCMU then Opus+FEC, first and keeps the others after them', async () => {
    expect(DEFAULT_CODEC_PREFERENCES).toEqual(['pcmu', 'opus']);
    const input = SAMPLE_OFFER_SDP.replace(
      'm=audio 49170 RTP/SAVPF 111 103 9 0 8 106 105 13 126',
      'm=audio 49170 RTP/SAVPF 111 103 9 0 8 18 106 105 13 126',
    ).replace('a=rtpmap:8 PCMA/8000', 'a=rtpmap:8 PCMA/8000\r\na=fmtp:18 annexb=no');
    const modify = createCodecModifier(DEFAULT_CODEC_PREFERENCES);
    const result = await modify({ type: 'offer', sdp: input });
    const sdp = result.sdp ?? '';

    expect(sdp).toContain('m=audio 49170 RTP/SAVPF 0 111 103 9 8 18 106 105 13 126');
    expect(sdp).toContain('a=fmtp:18 annexb=no');
    expect(sdp).toContain('a=rtpmap:103 ISAC/16000');
    expect(sdp).toContain('a=rtpmap:9 G722/8000');
    expect(sdp).toContain('a=fmtp:111 minptime=10;useinbandfec=1');
  });

  it('does not inject G729 into an SDP that did not offer it', async () => {
    const result = await createCodecModifier()({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    expect(result.sdp).toContain('m=audio 49170 RTP/SAVPF 0 111 103 9 8 106 105 13 126');
  });

  it('retains a dynamically mapped G729 payload after PCMA', async () => {
    const input = SAMPLE_OFFER_SDP.replace(
      'm=audio 49170 RTP/SAVPF 111 103 9 0 8 106 105 13 126',
      'm=audio 49170 RTP/SAVPF 111 103 9 0 8 96 106 105 13 126',
    ).replace('a=rtpmap:8 PCMA/8000', 'a=rtpmap:8 PCMA/8000\r\na=rtpmap:96 G729/8000');
    const result = await createCodecModifier()({ type: 'offer', sdp: input });
    expect(result.sdp).toContain('m=audio 49170 RTP/SAVPF 0 111 103 9 8 96 106 105 13 126');
    expect(result.sdp).toContain('a=rtpmap:96 G729/8000');
  });

  it('respects custom preference order and replaces existing useinbandfec=0', async () => {
    const input = SAMPLE_OFFER_SDP.replace('a=fmtp:111 minptime=10', 'a=fmtp:111 minptime=10;useinbandfec=0');
    const modify = createCodecModifier(['pcmu', 'opus']);
    const result = await modify({ type: 'offer', sdp: input });
    const sdp = result.sdp ?? '';

    expect(sdp).toContain('m=audio 49170 RTP/SAVPF 0 111 103 9 8 106 105 13 126');
    expect(sdp).toContain('a=fmtp:111 minptime=10;useinbandfec=1');
  });

  it('keeps to the codecs it is told to, in the order of preference', async () => {
    const modify = createCodecModifier(['pcma', 'opus'], ['Opus', 'PCMA']);
    const sdp = (await modify({ type: 'offer', sdp: SAMPLE_OFFER_SDP })).sdp ?? '';

    expect(sdp).toContain('m=audio 49170 RTP/SAVPF 8 111 106 105 13 126');
    expect(sdp).not.toMatch(/ISAC|G722|PCMU/);
  });

  it('leaves non-audio sections and unmatched SDPs untouched', async () => {
    const modify = createCodecModifier(['opus']);
    const noSdp = await modify({ type: 'offer' });
    expect(noSdp.sdp).toBeUndefined();

    const noAudio = await modify({ type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' });
    expect(noAudio.sdp).toContain('m=application');

    const unmatched = await createCodecModifier(['g729'], ['g729'])({
      type: 'offer',
      sdp: 'v=0\r\nm=audio 49170 RTP/SAVPF 9\r\na=rtpmap:9 G722/8000\r\n',
    });
    expect(unmatched.sdp).toContain('m=audio 49170 RTP/SAVPF 9');
  });

  it('leaves an offer whose wanted codec is absent untouched, though CN and DTMF are offered', async () => {
    // A real browser offer carries comfort noise (106, 105, 13) and
    // telephone-event (126) payloads. They are no audio codec: the offer
    // must not shrink to an m-line of them alone.
    const result = await createCodecModifier(['g729'], ['g729'])({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    expect(result.sdp).toBe(SAMPLE_OFFER_SDP);
  });
});

describe('SIP token credentials and digest authentication', () => {
  it('resolves identity, domain and raw token from JWT claims', () => {
    const token = tokenExpiringAt(2_000_000_000, 'alice');
    expect(resolveTokenCredentials(token, 'example.vml.voice.tel')).toEqual({
      identity: 'alice',
      account: 'AC11111111111111111111111111111111',
      domain: 'example.vml.voice.tel',
      token,
    });
  });

  it.each([null, 42, {}, '', 'x'.repeat(122), 'bob@host', 'bob\n', 'álîce'])('rejects invalid identity %j', (identity) => {
    const payload = Buffer.from(JSON.stringify({ grants: { identity } })).toString('base64url');
    expect(() => resolveTokenCredentials(`header.${payload}.sig`, 'example.org')).toThrowError(/31105/);
  });

  it.each([{}, { grants: {} }, { grants: { voice: { incoming: { allow: true } } } }])('throws 20101 for a token that grants no identity: %j', (claims) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    expect(() => resolveTokenCredentials(`header.${payload}.sig`, 'example.org')).toThrowError(/20101.*unable to validate your Access Token/);
  });

  it('throws AccessTokenInvalid (20101) when the token cannot be decoded', () => {
    expect(() => resolveTokenCredentials('not-a-jwt', 'example.vml.voice.tel')).toThrowError(/^AccessTokenInvalid \(20101\)/);
  });

  it('serializes a valid MD5 digest with token as password AND appended token="<JWT>" parameter', () => {
    const token = tokenExpiringAt(2_000_000_000, 'alice');
    const inner = new Core.DigestAuthentication(new Core.LoggerFactory(), undefined, 'alice', token);
    const auth = new TokenDigestAuthentication(inner, {
      identity: 'alice',
      domain: 'example.vml.voice.tel',
      token,
    });
    const ok = auth.authenticate(
      { method: 'REGISTER', ruri: 'sip:example.vml.voice.tel' } as never,
      { realm: 'example.vml.voice.tel', nonce: 'n-123', algorithm: 'MD5', qop: ['auth'] },
    );

    expect(ok).toBe(true);
    const header = auth.toString();
    const parsed = parseDigestHeader(header);

    expect(parsed.username).toBe('alice');
    expect(parsed.token).toBe(token);
    expect(verifyDigest(parsed, 'REGISTER', token)).toBe(true);
    expect(verifyDigest(parsed, 'REGISTER', 'wrong-secret')).toBe(false);
  });

  it('runs the authenticated-request hook only after digest authentication succeeds', () => {
    const token = tokenExpiringAt(2_000_000_000, 'alice');
    const inner = new Core.DigestAuthentication(new Core.LoggerFactory(), undefined, 'alice', token);
    const onAuthenticated = vi.fn();
    const auth = new TokenDigestAuthentication(inner, {
      identity: 'alice', domain: 'example.vml.voice.tel', token,
    }, onAuthenticated);
    const request = { method: 'REGISTER', ruri: 'sip:example.vml.voice.tel', extraHeaders: [] };

    expect(auth.authenticate(
      request as never,
      { realm: 'example.vml.voice.tel', nonce: 'n-hook', algorithm: 'MD5', qop: ['auth'] },
    )).toBe(true);
    expect(onAuthenticated).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('picks up a refreshed token from the credentials getter on subsequent challenges', () => {
    let current = tokenExpiringAt(2_000_000_000, 'alice');
    const inner = new Core.DigestAuthentication(new Core.LoggerFactory(), undefined, 'alice', current);
    const auth = new TokenDigestAuthentication(inner, () => ({
      identity: 'alice',
      domain: 'example.vml.voice.tel',
      token: current,
    }));

    expect(
      auth.authenticate(
        { method: 'REGISTER', ruri: 'sip:example.vml.voice.tel' } as never,
        { realm: 'example.vml.voice.tel', nonce: 'n-1', algorithm: 'MD5', qop: ['auth'] },
      ),
    ).toBe(true);
    const first = parseDigestHeader(auth.toString());
    expect(first.token).toBe(current);
    expect(verifyDigest(first, 'REGISTER', current)).toBe(true);

    current = tokenExpiringAt(2_000_003_600, 'alice');
    expect(
      auth.authenticate(
        { method: 'REGISTER', ruri: 'sip:example.vml.voice.tel' } as never,
        { realm: 'example.vml.voice.tel', nonce: 'n-2', algorithm: 'MD5', qop: ['auth'] },
      ),
    ).toBe(true);
    const second = parseDigestHeader(auth.toString());
    expect(second.token).toBe(current);
    expect(verifyDigest(second, 'REGISTER', current)).toBe(true);
  });

  it('maps SIP response status codes and X-Twilio-Error headers to VoiceMLError codes', () => {
    // The call path: a refusal of an INVITE keeps the precise destination codes.
    expect(mapSipResponseError(403, 'Forbidden', '31204').code).toBe(20101);
    expect(mapSipResponseError(403, 'Forbidden', '31205').code).toBe(20104);
    expect(mapSipResponseError(403, 'Token Expired').code).toBe(20104);
    expect(mapSipResponseError(403, 'Forbidden').code).toBe(ErrorCode.Authorization);
    expect(mapSipResponseError(401, 'Unauthorized').code).toBe(ErrorCode.Authorization);
    expect(mapSipResponseError(486, 'Busy Here').code).toBe(ErrorCode.BusyHere);
    expect(mapSipResponseError(404, 'Not Found').code).toBe(ErrorCode.NotFound);
    expect(mapSipResponseError(408, 'Request Timeout').code).toBe(ErrorCode.ConnectionTimeout);
    expect(mapSipResponseError(429, 'Too Many Requests').code).toBe(ErrorCode.RateExceeded);
    expect(mapSipResponseError(503, 'Service Unavailable').code).toBe(ErrorCode.TemporarilyUnavailable);
    expect(mapSipResponseError(418, 'Teapot').code).toBe(ErrorCode.UnknownError);
  });

  it('maps a refused registration to signalling codes, never a call destination’s', () => {
    // A registration has no callee: the destination codes become 53000, as a
    // failed registration is reported with signalling-stream codes.
    expect(mapRegisterResponseError(503, 'Service Unavailable').code).toBe(ErrorCode.SignalingConnectionError);
    expect(mapRegisterResponseError(404, 'Not Found').code).toBe(ErrorCode.SignalingConnectionError);
    expect(mapRegisterResponseError(486, 'Busy Here').code).toBe(ErrorCode.SignalingConnectionError);
    expect(mapRegisterResponseError(603, 'Decline').code).toBe(ErrorCode.SignalingConnectionError);
    expect(mapRegisterResponseError(480, 'Temporarily Unavailable').code).toBe(ErrorCode.SignalingConnectionError);
    expect(mapRegisterResponseError(503, 'Service Unavailable').message).toContain('SIP 503 Service Unavailable');

    // The registration-scoped faults keep their precise codes.
    expect(mapRegisterResponseError(403, 'Forbidden').code).toBe(ErrorCode.Authorization);
    expect(mapRegisterResponseError(403, 'Forbidden', '31205').code).toBe(20104);
    expect(mapRegisterResponseError(408, 'Request Timeout').code).toBe(ErrorCode.ConnectionTimeout);
    expect(mapRegisterResponseError(429, 'Too Many Requests').code).toBe(ErrorCode.RateExceeded);
    expect(mapRegisterResponseError(418, 'Teapot').code).toBe(ErrorCode.UnknownError);
  });

  it('encodes custom parameters into a JSON X-VoiceML-Params header and decodes JSON + per-param fallbacks', () => {
    expect(encodeParamHeaders({})).toEqual([]);

    const headers = encodeParamHeaders({
      To: '+15550001111',
      Order_Id: 'abc-123\r\nInjected: bad',
      '': 'dropped',
    });

    expect(headers).toHaveLength(1);
    expect(headers[0].startsWith('X-VoiceML-Params: ')).toBe(true);
    expect(headers[0]).not.toMatch(/[\r\n]/);

    const decoded = extractCustomParameters({
      'X-Voiceml-Params': [{ raw: headers[0].slice('X-VoiceML-Params: '.length) }],
    });
    expect(decoded.get('To')).toBe('+15550001111');
    expect(decoded.get('Order_Id')).toBe('abc-123\r\nInjected: bad');
    expect(decoded.has('')).toBe(false);

    const fallback = extractCustomParameters({
      'X-Voiceml-Param-ticket': [{ raw: '42' }],
      'X-Twilio-Param-region': [{ raw: 'us1' }],
      'X-Voiceml-Params': [{ raw: '{not-valid-json' }],
    });
    expect(fallback.get('ticket')).toBe('42');
    expect(fallback.get('region')).toBe('us1');
  });

  it('serializes non-string parameter values as JSON strings, as the platform decoder requires', () => {
    // The platform edge parses X-VoiceML-Params as a strict JSON object of
    // strings; a number, boolean or nested value would fail the decode and
    // fail the call. encodeParamHeaders coerces every value with String().
    const headers = encodeParamHeaders({
      To: 123 as unknown as string,
      Flag: true as unknown as string,
      Nested: { deep: 1 } as unknown as string,
    });

    expect(headers).toHaveLength(1);
    const parsed: unknown = JSON.parse(headers[0].slice('X-VoiceML-Params: '.length));
    expect(parsed).toEqual({ To: '123', Flag: 'true', Nested: '[object Object]' });
    for (const value of Object.values(parsed as Record<string, unknown>)) {
      expect(typeof value).toBe('string');
    }
  });
});
