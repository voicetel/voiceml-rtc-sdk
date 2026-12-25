import { afterEach, expect, it, vi } from 'vitest';
import { EndpointEvents } from '../src/endpoint-events';
import { VERSION } from '../src/version.js';
import { Logger } from '../src/logger';

const ENDPOINT = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
const CALL = { parameters: { CallSid: 'CA11111111111111111111111111111111' }, codec: 'opus' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function make(tokenValue = 'token-one') {
  let now = 1_700_000_000_000;
  let token = tokenValue;
  const events = new EndpointEvents(() => token, new Logger('test', 'silent'), () => now);
  return {
    events,
    advance: (ms: number) => { now += ms; },
    setToken: (value: string) => { token = value; },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('buffers before discovery, then posts the platform feedback event with token authentication', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();

  await events.postFeedback(5, 'one-way-audio', 'OUTGOING', CALL);
  expect(fetch).not.toHaveBeenCalled();
  events.setEndpoint(ENDPOINT);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

  const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(ENDPOINT);
  expect(options.method).toBe('POST');
  expect(options.redirect).toBe('error');
  expect(options.headers).toEqual({ 'Content-Type': 'application/json', 'X-Twilio-Token': 'token-one' });
  const event = JSON.parse(String(options.body));
  expect(event).toMatchObject({
    group: 'feedback', level: 'INFO', name: 'received', payload_type: 'application/json',
    private: false, publisher: 'twilio-js-sdk', publisher_metadata: {}, timestamp: '2023-11-14T22:13:20.000Z',
    payload: {
      aggressive_nomination: false, browser_extension: false, dscp: false,
      ice_restart_enabled: true, platform: 'WebRTC', direction: 'OUTGOING',
      call_sid: CALL.parameters.CallSid, audio_codec: 'opus', quality_score: 5, issue_name: 'one-way-audio',
    },
  });
  expect(options.body).not.toContain('token-one');
});

it('resolves a direct send after its first attempt, while a later event is buffered', async () => {
  const first = deferred<Response>();
  const second = deferred<Response>();
  const fetch = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  let firstSettled = false;
  const sending = events.postFeedback(4, 'echo', 'OUTGOING', CALL);
  sending.then(() => { firstSettled = true; });
  await Promise.resolve();
  expect(firstSettled).toBe(false);

  await events.postFeedback(null, null, 'INCOMING', CALL);
  expect(fetch).toHaveBeenCalledOnce();
  first.resolve(new Response(null, { status: 202 }));
  await sending;
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const firstBody = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
  const secondBody = JSON.parse(String((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body));
  expect(firstBody.name).toBe('received');
  expect(secondBody.name).toBe('received-none');
  second.resolve(new Response(null, { status: 202 }));
});

it('retries a server failure with a refreshed token', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 503, headers: { 'Retry-After': '2' } })))
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events, setToken } = make();
  events.setEndpoint(ENDPOINT);

  await events.postFeedback(3, 'noisy-call', 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledOnce();
  setToken('token-two');
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
  const options = (fetch.mock.calls[1] as unknown as [string, RequestInit])[1];
  expect(options.headers).toMatchObject({ 'X-Twilio-Token': 'token-two' });
});

it('uses Retry-After as a minimum without shortening exponential backoff', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 503 })))
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '1' } })))
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([
  { status: 503, retryAfter: '-1' },
  { status: 500, retryAfter: '60' },
])('ignores invalid or unsupported Retry-After values on HTTP $status', async ({ status, retryAfter }) => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status, headers: { 'Retry-After': retryAfter } })))
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('waits for a successful response body and retries a body failure', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const body = deferred<string>();
  const response = {
    ok: true, status: 200, headers: new Headers(), text: () => body.promise,
  } as Response;
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(response))
    .mockImplementationOnce(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  let settled = false;
  const sending = events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  sending.then(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  body.reject(new Error('reset during body'));
  await sending;
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([400, 503])('waits for an HTTP %d error body without replacing its outcome', async status => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const body = deferred<string>();
  const response = {
    ok: false, status, headers: new Headers(), text: () => body.promise,
  } as Response;
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(response))
    .mockImplementation(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  let settled = false;
  const sending = events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  sending.then(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  body.reject(new Error('reset during error body'));
  await sending;
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(status === 503 ? 1000 : 60_000);
  expect(fetch).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
});

it('does not retry a non-retryable response', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 400 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  await events.postFeedback(2, 'choppy-audio', 'OUTGOING', CALL);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledOnce();
});

it('clears buffered feedback instead of carrying it to another identity', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', CALL);
  events.clear();
  events.setEndpoint(ENDPOINT);
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects insecure endpoint metadata without sending', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint('http://events.voiceml.voicetel.com/v4/EndpointEvents');
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', CALL);
  expect(fetch).not.toHaveBeenCalled();
});

it('destroy accepts nothing new and never schedules another retry', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', CALL);
  events.destroy();
  await events.postFeedback(5, 'echo', 'OUTGOING', CALL);
  await vi.advanceTimersByTimeAsync(60_000);
  // Destruction drains the buffered event once, but never retries that drain.
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects an arbitrary HTTPS origin or unexpected event path', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  for (const endpoint of [
    'https://events.attacker.invalid/v4/EndpointEvents',
    'https://events.voiceml.voicetel.com/v4/OtherEvents',
  ]) {
    events.setEndpoint(endpoint);
    await events.postFeedback(1, 'dropped-call', 'OUTGOING', CALL);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('pins an explicit custom endpoint against setup-metadata replacement', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const custom = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
  const events = new EndpointEvents(() => 'token', new Logger('test', 'silent'), Date.now, custom);
  events.setEndpoint(ENDPOINT);
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledOnce();
  expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(custom);

  for (const invalid of [
    'http://events.voiceml.voicetel.com/v4/EndpointEvents',
    'https://events.voiceml.voicetel.com/v4/OtherEvents',
    'https://user@events.voiceml.voicetel.com/v4/EndpointEvents',
    'https://events.voiceml.voicetel.com/v4/EndpointEvents?target=other',
  ]) {
    expect(() => new EndpointEvents(() => 'token', new Logger('test', 'silent'), Date.now, invalid)).toThrow('endpointEventsUrl');
  }
});

it('drops feedback with no call identifier, but correlates a temporary outbound ID', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', { parameters: {}, codec: undefined });
  expect(fetch).not.toHaveBeenCalled();

  const temporary = 'TJSaaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await events.postFeedback(1, 'dropped-call', 'OUTGOING', {
    parameters: {}, codec: undefined, outboundConnectionId: temporary,
  });
  expect(fetch).toHaveBeenCalledOnce();
  const options = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
  const event = JSON.parse(String(options.body));
  expect(event.payload.temp_call_sid).toBe(temporary);
  expect(event.payload.call_sid).toBeUndefined();
});

it('never requeues an in-flight event after clear changes the principal', async () => {
  vi.useFakeTimers();
  const response = deferred<Response>();
  const fetch = vi.fn(() => response.promise);
  vi.stubGlobal('fetch', fetch);
  const { events, setToken } = make();
  events.setEndpoint(ENDPOINT);
  const sending = events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  events.clear();
  setToken('new-principal');
  response.resolve(new Response(null, { status: 503 }));
  await sending;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledOnce();
});

it('destroy starts all remaining final requests concurrently, without retries', async () => {
  const first = deferred<Response>();
  const fetch = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  const sending = events.postFeedback(1, 'echo', 'OUTGOING', CALL);
  await events.postFeedback(2, 'echo', 'OUTGOING', CALL);
  await events.postFeedback(3, 'echo', 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledOnce();

  events.destroy();
  expect(fetch).toHaveBeenCalledTimes(3);
  first.resolve(new Response(null, { status: 503 }));
  await sending;
  await Promise.resolve();
  expect(fetch).toHaveBeenCalledTimes(3);
});

const SAMPLE = {
  timestamp: 1_700_000_000_000,
  audioInputLevel: 11122,
  audioOutputLevel: 2138,
  bytesReceived: 8600,
  bytesSent: 8600,
  packetsLost: 1,
  packetsLostFraction: 2.3456,
  packetsReceived: 50,
  packetsSent: 51,
  codecName: 'opus',
  jitter: 0.04,
  mos: 4.397229249317001,
  rtt: 77,
  localAddress: '192.0.2.1',
  remoteAddress: '198.51.100.2',
  totals: {
    bytesReceived: 63640, bytesSent: 83936, packetsLost: 3,
    packetsLostFraction: 1.2, packetsReceived: 370, packetsSent: 488,
  },
};

it('posts a batch of quality samples as one metrics-sample event, field-mapped as documented', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postMetrics(
    [
      { ...SAMPLE, inputVolume: 0.25, outputVolume: 0.5 },
      { ...SAMPLE, timestamp: 1_700_000_001_000, mos: null, rtt: undefined },
    ],
    'OUTGOING', CALL,
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

  const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
  expect(body).toMatchObject({
    group: 'quality-metrics-samples', level: 'INFO', name: 'metrics-sample',
    payload_type: 'application/json', private: false, publisher: 'twilio-js-sdk',
    publisher_metadata: {},
  });
  const [one, two] = body.payload;
  expect(one).toEqual({
    audio_codec: 'opus', audio_level_in: 11122, audio_level_out: 2138,
    bytes_received: 8600, bytes_sent: 8600,
    call_volume_input: 0.25, call_volume_output: 0.5,
    jitter: 0.04, mos: 4.4, packets_lost: 1, packets_lost_fraction: 2.35,
    packets_received: 50, rtt: 77, timestamp: '2023-11-14T22:13:20.000Z',
    total_bytes_received: 63640, total_bytes_sent: 83936, total_packets_lost: 3,
    total_packets_received: 370, total_packets_sent: 488,
    call_sid: CALL.parameters.CallSid, dscp: false, direction: 'OUTGOING', sdk_version: VERSION,
  });
  expect(two.mos).toBeUndefined();
  expect(two.rtt).toBeUndefined();
});

it('sends quality samples to EndpointMetrics on the same host, and other events to EndpointEvents', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await events.postQualityEvent('WARN', 'network-quality-warning-raised', 'high-jitter', { data: {} }, 'OUTGOING', CALL);
  await events.postFeedback(5, 'echo', 'OUTGOING', CALL);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));

  const urls = fetch.mock.calls.map((call) => (call as unknown as [string])[0]);
  expect(urls).toEqual([
    'https://events.voiceml.voicetel.com/v4/EndpointMetrics', ENDPOINT, ENDPOINT,
  ]);
});

it('drops quality events for a call with no CallSid and no outbound connection id', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);
  const anonymous = { parameters: {}, codec: undefined };

  await events.postMetrics([SAMPLE], 'OUTGOING', anonymous);
  await events.postQualityEvent('WARN', 'network-quality-warning-raised', 'high-jitter', { data: {} }, 'OUTGOING', anonymous);
  expect(fetch).not.toHaveBeenCalled();
});

it('posts a quality event with its payload over the default payload', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postQualityEvent(
    'WARN', 'network-quality-warning-raised', 'high-jitter',
    { data: { threshold: 30, values: [31.234, 30.5] } },
    'INCOMING', CALL,
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

  const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
  expect(body).toMatchObject({
    group: 'network-quality-warning-raised', level: 'WARN', name: 'high-jitter',
    payload_type: 'application/json', private: false, publisher: 'twilio-js-sdk',
    payload: {
      aggressive_nomination: false, browser_extension: false, dscp: false,
      ice_restart_enabled: true, platform: 'WebRTC', direction: 'INCOMING',
      call_sid: CALL.parameters.CallSid, audio_codec: 'opus',
      data: { threshold: 30, values: [31.234, 30.5] },
    },
  });
});

it('stops sending quality samples once the platform refuses them, and keeps feedback and warnings', async () => {
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 400 })))
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await new Promise((done) => setTimeout(done, 0));

  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await events.postQualityEvent('WARN', 'network-quality-warning-raised', 'high-jitter', { data: {} }, 'OUTGOING', CALL);
  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

  const groups = fetch.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).group as string);
  expect(groups).toEqual(['quality-metrics-samples', 'network-quality-warning-raised']);
  await events.postFeedback(5, 'echo', 'OUTGOING', CALL);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
});

it.each([401, 403])('drops an HTTP %d metrics batch and resumes after the token changes', async status => {
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status })))
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events, setToken } = make();
  events.setEndpoint(ENDPOINT);

  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledOnce();

  setToken('token-two');
  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  expect(fetch).toHaveBeenCalledTimes(2);
  const options = (fetch.mock.calls[1] as unknown as [string, RequestInit])[1];
  expect(options.headers).toMatchObject({ 'X-Twilio-Token': 'token-two' });
});

it('drops the samples queued behind a refused one, and delivers what follows', async () => {
  const first = deferred<Response>();
  const fetch = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  const sending = events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await events.postQualityEvent('WARN', 'network-quality-warning-raised', 'high-jitter', { data: {} }, 'OUTGOING', CALL);
  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  first.resolve(new Response(null, { status: 400 }));
  await sending;

  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const second = JSON.parse(String((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body));
  expect(second.group).toBe('network-quality-warning-raised');
  await new Promise((done) => setTimeout(done, 0));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('sends the samples again to another endpoint after a refusal', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 400 })))
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
  vi.stubGlobal('fetch', fetch);
  const { events } = make();
  events.setEndpoint(ENDPOINT);

  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledOnce();

  events.setEndpoint('https://events.voiceml.voicetel.com/v4/EndpointEvents?x=1');
  events.setEndpoint('https://events2.voiceml.voicetel.com/v4/EndpointEvents');
  await events.postMetrics([SAMPLE], 'OUTGOING', CALL);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
});
