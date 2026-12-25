// EndpointEvents publication, following the platform's event shape and outbox
// boundaries: call feedback, the per-second quality samples and the quality
// warnings a call raises. This is deliberately not a general application
// event API: only a Call's own events can create entries here.

import { InvalidArgumentError } from './errors.js';
import type { Logger } from './logger.js';
import type { CallDirection, CallSample, FeedbackIssue, FeedbackScoreInput } from './types.js';
import { VERSION } from './version.js';

const MAX_EVENTS = 200;
const MAX_AGE_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 100;
const RETRY_MAX_MS = 30_000;

interface FeedbackCall {
  readonly parameters: Record<string, string>;
  readonly codec: string | undefined;
  readonly outboundConnectionId?: string | undefined;
}

/** A per-second quality sample with the volumes of its second. */
export interface MetricsSample extends CallSample {
  /** The input volume in force when the sample was taken. */
  inputVolume?: number | undefined;
  /** The output volume in force when the sample was taken. */
  outputVolume?: number | undefined;
}

interface Entry {
  readonly event: Record<string, unknown>;
  readonly createdAt: number;
  readonly generation: number;
}

type Outcome = {
  kind: 'accepted' | 'retry' | 'drop';
  retryAfterMs?: number | undefined;
  detail?: string | undefined;
  status?: number | undefined;
};

function validEndpoint(value: string, hosted: boolean): string | undefined {
  try {
    const url = new URL(value);
    const forbidden = [
      url.protocol !== 'https:', !url.host, Boolean(url.username), Boolean(url.password),
      Boolean(url.search), Boolean(url.hash),
    ].some(Boolean);
    if (forbidden) return undefined;
    const normalized = url.href.replace(/\/$/, '');
    if (new URL(normalized).pathname !== '/v4/EndpointEvents') return undefined;
    // Setup metadata is trusted only on VoiceML's hosted API zone. A custom
    // deployment must name its endpoint explicitly in SipTransportOptions.
    const hostedHost = [url.host === 'voiceml.voicetel.com', url.host.endsWith('.voiceml.voicetel.com')].some(Boolean);
    if (hosted && !hostedHost) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

function isBrowserExtension(): boolean {
  const root = globalThis as unknown as {
    browser?: { runtime?: { id?: string } };
    chrome?: { runtime?: { id?: string } };
  };
  return Boolean(root.browser?.runtime?.id || root.chrome?.runtime?.id);
}

function feedbackEntry(
  score: FeedbackScoreInput | null,
  issue: FeedbackIssue | null | undefined,
  direction: CallDirection,
  call: FeedbackCall,
  now: number,
  generation: number,
  publisherMetadata: Readonly<Record<string, string>>,
  dscp: boolean,
): Entry {
  const payload = defaultPayload(direction, call, dscp);
  if (score !== null) {
    payload.quality_score = score;
    if (issue !== undefined) payload.issue_name = issue;
  }
  return eventEntry(
    'INFO', 'feedback', score === null ? 'received-none' : 'received',
    payload, now, generation, publisherMetadata,
  );
}

/** What every call event carries. */
function defaultPayload(direction: CallDirection, call: FeedbackCall, dscp: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    aggressive_nomination: false,
    browser_extension: isBrowserExtension(),
    dscp,
    ice_restart_enabled: true,
    platform: 'WebRTC',
    sdk_version: VERSION,
    direction,
  };
  const callSid = call.parameters.CallSid;
  // A temporary identifier is not a CallSid on the wire.
  if (callSid && !callSid.startsWith('TJ')) payload.call_sid = callSid;
  if (call.outboundConnectionId) payload.temp_call_sid = call.outboundConnectionId;
  if (call.codec) payload.audio_codec = call.codec;
  return payload;
}

/** A general event envelope, the shape the platform's publisher accepts. */
function eventEntry(
  level: 'INFO' | 'WARN',
  group: string,
  name: string,
  payload: Record<string, unknown> | unknown[],
  now: number,
  generation: number,
  publisherMetadata: Readonly<Record<string, string>>,
): Entry {
  return {
    createdAt: now,
    generation,
    event: {
      group, level, name,
      payload, payload_type: 'application/json', private: false,
      publisher: 'twilio-js-sdk', publisher_metadata: { ...publisherMetadata },
      timestamp: new Date(now).toISOString(),
    },
  };
}

/** The wire shape of one quality sample. */
function formatMetric(sample: MetricsSample): Record<string, unknown> {
  return {
    audio_codec: sample.codecName,
    audio_level_in: sample.audioInputLevel,
    audio_level_out: sample.audioOutputLevel,
    bytes_received: sample.bytesReceived,
    bytes_sent: sample.bytesSent,
    call_volume_input: sample.inputVolume,
    call_volume_output: sample.outputVolume,
    jitter: sample.jitter,
    mos: sample.mos === null ? undefined : Math.round(sample.mos * 100) / 100,
    packets_lost: sample.packetsLost,
    packets_lost_fraction: Math.round(sample.packetsLostFraction * 100) / 100,
    packets_received: sample.packetsReceived,
    rtt: sample.rtt,
    timestamp: new Date(sample.timestamp).toISOString(),
    total_bytes_received: sample.totals.bytesReceived,
    total_bytes_sent: sample.totals.bytesSent,
    total_packets_lost: sample.totals.packetsLost,
    total_packets_received: sample.totals.packetsReceived,
    total_packets_sent: sample.totals.packetsSent,
  };
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  let delay: number;
  if (/^\d+$/.test(trimmed)) {
    delay = Number.parseInt(trimmed, 10) * 1000;
  } else {
    // Negative or fractional numbers are not delta-seconds. Date.parse would
    // otherwise interpret some of them as calendar years.
    if (/^[-+]?[\d.]+$/.test(trimmed)) return undefined;
    const date = Date.parse(trimmed);
    if (!Number.isFinite(date)) return undefined;
    delay = date - now;
  }
  if (!(delay > 0)) return undefined;
  return Math.min(delay, MAX_AGE_MS);
}

function isMetrics(event: Record<string, unknown>): boolean {
  return event.group === 'quality-metrics-samples';
}

// Twilio's Voice SDK sends a batch of quality samples to EndpointMetrics, on
// the host of EndpointEvents, and every other event to EndpointEvents
// (the VoiceML platform serves both).
function metricsEndpoint(endpoint: string): string {
  return endpoint.replace(/\/v4\/EndpointEvents$/, '/v4/EndpointMetrics');
}

/** A small, ordered, bounded EndpointEvents outbox for call feedback. */
export class EndpointEvents {
  private endpoint: string | undefined;
  private readonly configuredEndpoint: string | undefined;
  private entries: Entry[] = [];
  private sending = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;
  private generation = 0;
  private destroyed = false;
  // A platform that refuses the quality samples (one without EndpointMetrics
  // answers 404) is not asked again for them until the endpoint or token changes.
  private metricsRefused = false;
  private metricsRefusalLogged = false;
  private metricsToken: string | undefined;
  private readonly publisherMetadata: Record<string, string> = {};
  private dscpOf: () => boolean = () => false;

  constructor(
    private token: () => string,
    private log: Logger,
    private readonly now: () => number = Date.now,
    configuredEndpoint?: string,
    metadata: {
      appName?: string | undefined;
      appVersion?: string | undefined;
      /** The `dscp` setting in force, as the feedback payload reports it. */
      dscp?: () => boolean;
    } = {},
  ) {
    if (metadata.appName !== undefined) this.publisherMetadata.app_name = metadata.appName;
    if (metadata.appVersion !== undefined) this.publisherMetadata.app_version = metadata.appVersion;
    if (metadata.dscp !== undefined) this.dscpOf = metadata.dscp;
    if (configuredEndpoint !== undefined) {
      const endpoint = validEndpoint(configuredEndpoint, false);
      if (!endpoint) throw new InvalidArgumentError('SipTransport endpointEventsUrl must be an HTTPS /v4/EndpointEvents URL.');
      this.configuredEndpoint = endpoint;
      this.endpoint = endpoint;
    }
  }

  setLogger(logger: Logger): void {
    this.log = logger;
  }

  /** Ownership token for one authenticated setup exchange. */
  get currentGeneration(): number {
    return this.generation;
  }

  /** A Call keeps the publisher metadata in force when it is created. */
  metadataSnapshot(): Readonly<Record<string, string>> {
    return { ...this.publisherMetadata };
  }

  /** Updates metadata for later Calls; existing Calls keep their publisher's. */
  setMetadata(metadata: { appName?: string | undefined; appVersion?: string | undefined }): void {
    const fields = [
      ['appName', 'app_name'],
      ['appVersion', 'app_version'],
    ] as const;
    for (const [option, key] of fields) {
      if (!Object.prototype.hasOwnProperty.call(metadata, option)) continue;
      const value = metadata[option];
      if (value === undefined) {
        delete this.publisherMetadata[key];
      } else {
        this.publisherMetadata[key] = value;
      }
    }
  }

  /** Learns the /v4/EndpointEvents URL from authenticated setup metadata. */
  setEndpoint(value: string): void {
    if (this.destroyed) return;
    // Without an explicit custom endpoint, only VoiceML's hosted API zone is
    // allowed to receive the access token. A custom endpoint is fixed at
    // construction and cannot be replaced by a SIP response.
    const endpoint = validEndpoint(value, this.configuredEndpoint === undefined);
    if (!endpoint || (this.configuredEndpoint !== undefined && endpoint !== this.configuredEndpoint)) {
      this.log.warn('Ignoring an untrusted endpoint-events URL.');
      return;
    }
    if (endpoint === this.endpoint) return;
    this.endpoint = endpoint;
    this.metricsRefused = false;
    this.metricsRefusalLogged = false;
    if (this.entries.length > 0 && !this.retryTimer) this.flush();
  }

  postFeedback(
    score: FeedbackScoreInput | null,
    issue: FeedbackIssue | null | undefined,
    direction: CallDirection,
    call: FeedbackCall,
    metadata: Readonly<Record<string, string>> = this.publisherMetadata,
  ): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    // Non-error events without either call identifier are dropped, as the
    // publisher contract has it. Never publish an uncorrelated event just
    // because an endpoint happened to be discovered through REGISTER first.
    if (!call.parameters.CallSid && !call.outboundConnectionId) return Promise.resolve();
    this.entries.push(feedbackEntry(score, issue, direction, call, this.now(), this.generation, metadata, this.dscpOf()));
    this.enforceBounds();

    // A direct send resolves after its first attempt. Anything behind another
    // send or retry is buffered and resolves immediately.
    if (!this.endpoint || this.sending || this.retryTimer) return Promise.resolve();
    return this.sendNext();
  }

  /**
   * Posts a batch of per-second quality samples, as the
   * quality-metrics-samples/metrics-sample event: one event whose payload is
   * the batch, each sample field-mapped to the wire shape and merged with
   * the call's identity.
   */
  postMetrics(
    samples: MetricsSample[],
    direction: CallDirection,
    call: FeedbackCall,
    metadata: Readonly<Record<string, string>> = this.publisherMetadata,
  ): Promise<void> {
    if (this.destroyed || samples.length === 0) return Promise.resolve();
    this.refreshMetricsToken();
    if (this.metricsRefused) return Promise.resolve();
    // Non-error events without either call identifier are dropped, as
    // the publisher contract has it.
    if (!call.parameters.CallSid && !call.outboundConnectionId) return Promise.resolve();
    const payload = samples.map(formatMetric).map((sample) => ({ ...sample, ...this.metricFields(direction, call) }));
    this.entries.push(eventEntry(
      'INFO', 'quality-metrics-samples', 'metrics-sample', payload, this.now(), this.generation, metadata,
    ));
    this.enforceBounds();
    if (!this.endpoint || this.sending || this.retryTimer) return Promise.resolve();
    return this.sendNext();
  }

  private refreshMetricsToken(): void {
    const token = this.token();
    if (token !== this.metricsToken) {
      this.metricsToken = token;
      this.metricsRefused = false;
      this.metricsRefusalLogged = false;
    }
  }

  /** The call's identity, merged into every sample of a batch. */
  private metricFields(direction: CallDirection, call: FeedbackCall): Record<string, unknown> {
    const callSid = call.parameters.CallSid;
    return {
      call_sid: callSid && !callSid.startsWith('TJ') ? callSid : undefined,
      dscp: this.dscpOf(),
      sdk_version: VERSION,
      direction,
    };
  }

  /**
   * Posts one call-quality event: the payload
   * merges over the call's default payload.
   */
  postQualityEvent(
    level: 'INFO' | 'WARN',
    group: string,
    name: string,
    payload: Record<string, unknown>,
    direction: CallDirection,
    call: FeedbackCall,
    metadata: Readonly<Record<string, string>> = this.publisherMetadata,
  ): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (!call.parameters.CallSid && !call.outboundConnectionId) return Promise.resolve();
    const merged = { ...defaultPayload(direction, call, this.dscpOf()), ...payload };
    this.entries.push(eventEntry(level, group, name, merged, this.now(), this.generation, metadata));
    this.enforceBounds();
    if (!this.endpoint || this.sending || this.retryTimer) return Promise.resolve();
    return this.sendNext();
  }

  /** A new account or identity does not inherit queued feedback. */
  clear(): void {
    this.entries = [];
    this.retryAttempt = 0;
    this.clearRetry();
    // An in-flight request can finish, but can never be queued again with the
    // new principal's token after a transient failure.
    this.generation += 1;
  }

  /** Starts every final request at once, excluding the one already in flight. */
  destroy(): void {
    this.destroyed = true;
    this.clearRetry();
    this.enforceBounds();
    if (!this.endpoint) {
      this.entries = [];
      return;
    }
    const remaining = this.entries.splice(0).filter(entry => !this.metricsRefused || !isMetrics(entry.event));
    for (const entry of remaining) {
      void this.deliver(entry.event).then(outcome => {
        if (outcome.kind === 'accepted') return;
        if (isMetrics(entry.event) && outcome.kind === 'drop') return;
        this.logFailure(outcome, false);
      });
    }
  }

  private flush(): void {
    if (this.destroyed) return;
    this.enforceBounds();
    if (!this.sending && this.entries.length > 0 && this.endpoint && !this.retryTimer) {
      void this.sendNext();
    }
  }

  private sendNext(): Promise<void> {
    const entry = this.entries.shift();
    if (!entry || !this.endpoint) return Promise.resolve();
    this.sending = true;
    return this.deliver(entry.event)
      .then(outcome => this.settle(entry, outcome))
      .finally(() => {
        this.sending = false;
        this.flush();
      });
  }

  private async deliver(event: Record<string, unknown>): Promise<Outcome> {
    try {
      const url = isMetrics(event) ? metricsEndpoint(this.endpoint!) : this.endpoint!;
      const response = await fetch(url, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Twilio-Token': this.token() },
        body: JSON.stringify(event), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        // A response is not delivered until its body has completed. A reset or
        // timeout while reading it is therefore retryable.
        await response.text();
        return { kind: 'accepted' };
      }
      // Error bodies are also within the attempt deadline. A body failure does
      // not replace the original HTTP outcome (in particular, 400 stays final).
      await response.text().catch(() => undefined);
      const retry = response.status === 429 || (response.status >= 500 && response.status <= 599);
      const retryAfterMs = response.status === 429 || response.status === 503
        ? parseRetryAfter(response.headers.get('Retry-After'), this.now())
        : undefined;
      return { kind: retry ? 'retry' : 'drop', retryAfterMs, detail: `HTTP ${response.status}`, status: response.status };
    } catch {
      return { kind: 'retry', detail: 'network error or timeout' };
    }
  }

  private settle(entry: Entry, outcome: Outcome): void {
    if (entry.generation !== this.generation) return;
    if (outcome.kind === 'accepted') {
      // Keep the backoff level while a backlog remains. It resets only after
      // the outbox drains, rather than after every individual success.
      if (this.entries.length === 0) this.retryAttempt = 0;
      return;
    }
    // The destroy drain has its own terminal logging. An ordinary in-flight
    // result after destroy is ignored.
    if (this.destroyed) return;
    if (outcome.kind === 'drop') {
      if (isMetrics(entry.event)) {
        // Authentication failures and one rejected batch are not a permanent
        // refusal of EndpointMetrics. Keep the existing opt-out for responses
        // that say this route or payload is not accepted.
        if ([400, 404, 405, 410].includes(outcome.status ?? 0)) {
          this.refuseMetrics(outcome);
        } else {
          this.logFailure(outcome);
        }
        return;
      }
      this.logFailure(outcome);
      return;
    }
    if (this.now() - entry.createdAt > MAX_AGE_MS) {
      this.logFailure(outcome, false);
      return;
    }
    this.logFailure(outcome);
    this.entries.unshift(entry);
    this.scheduleRetry(outcome.retryAfterMs);
  }

  // The platform answered a metrics batch with a refusal that retrying will
  // not change: stop sending samples there, and say so once.
  private refuseMetrics(outcome: Outcome): void {
    this.metricsRefused = true;
    this.entries = this.entries.filter(entry => !isMetrics(entry.event));
    if (this.metricsRefusalLogged) return;
    this.metricsRefusalLogged = true;
    const detail = outcome.detail ? ` (${outcome.detail})` : '';
    this.log.warn(`The platform does not accept call quality samples at the event endpoint${detail}; not sending more.`);
  }

  private logFailure(outcome: Outcome, willRetry = true): void {
    const detail = outcome.detail ? ` (${outcome.detail})` : '';
    if (outcome.kind === 'retry') {
      this.log.warn(willRetry
        ? `Unable to publish an endpoint event${detail}; buffering and retrying.`
        : `Endpoint event publication failed${detail}.`);
    } else if (outcome.kind === 'drop') {
      this.log.warn(`Dropped an endpoint event after a non-retryable response${detail}.`);
    }
  }

  private scheduleRetry(asked: number | undefined): void {
    if (this.retryTimer || this.destroyed) return;
    const ceiling = Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(this.retryAttempt++, 5));
    const backoff = Math.max(RETRY_MIN_MS, Math.floor(Math.random() * ceiling));
    const wait = Math.max(backoff, asked ?? 0);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.flush();
    }, wait);
  }

  private enforceBounds(): void {
    const oldest = this.now() - MAX_AGE_MS;
    this.entries = this.entries.filter(entry => entry.createdAt >= oldest);
    if (this.entries.length > MAX_EVENTS) {
      this.entries.splice(0, this.entries.length - MAX_EVENTS);
      this.log.warn(`Dropped the oldest endpoint events beyond ${MAX_EVENTS}.`);
    }
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
