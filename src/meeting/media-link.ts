// Watches one media connection of a meeting session. The browser recovers a
// short interruption by itself; a connection that failed, stays interrupted,
// or never comes up is reported once, so that recovery can replace it. A loss
// carries a best-effort diagnostic snapshot: states, negotiation age, and
// ICE candidate and pair counts, never addresses, descriptions or credentials.

import type {
  MeetingAddressFamily,
  MeetingCandidateCount,
  MeetingMediaDiagnostics,
} from './types.js';

/** How long an interrupted media connection may take to heal by itself. */
export const MEDIA_INTERRUPTION_MS = 5_000;
/** How long a negotiated media connection may take to come up. */
export const MEDIA_CONNECT_MS = 15_000;
/** How long collecting the failure statistics may take before it reports what it already has. */
export const MEDIA_DIAGNOSTICS_TIMEOUT_MS = 1_000;

export interface MediaLinkEvents {
  onConnected(): void;
  /** The connection has to be replaced. Told once, with a best-effort diagnostic snapshot. */
  onLost(diagnostics: Promise<MeetingMediaDiagnostics>): void;
}

interface StatsEntry {
  [key: string]: unknown;
  type?: unknown;
  candidateType?: unknown;
  protocol?: unknown;
  address?: unknown;
  ip?: unknown;
  addressFamily?: unknown;
  state?: unknown;
  nominated?: unknown;
  selected?: unknown;
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function reportedFamily(value: unknown): MeetingAddressFamily | undefined {
  if (typeof value !== 'string') return undefined;
  const family = value.toLowerCase();
  return family === 'ipv4' || family === 'ipv6' ? family : undefined;
}

function familyFromAddress(value: unknown): MeetingAddressFamily {
  if (typeof value !== 'string' || value === '') return 'unknown';
  const plain = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (plain.includes(':')) return 'ipv6';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(plain)) return 'ipv4';
  return 'unknown';
}

function addressFamilyOf(entry: StatsEntry): MeetingAddressFamily {
  return reportedFamily(entry.addressFamily) ??
    familyFromAddress(entry.address !== undefined ? entry.address : entry.ip);
}

function addCandidate(counts: Map<string, MeetingCandidateCount>, entry: StatsEntry): void {
  const type = textOf(entry.candidateType, 'unknown');
  const protocol = textOf(entry.protocol, 'unknown').toLowerCase();
  const addressFamily = addressFamilyOf(entry);
  const key = `${type}\0${protocol}\0${addressFamily}`;
  const existing = counts.get(key);
  if (existing !== undefined) {
    existing.count += 1;
  } else {
    counts.set(key, { type, protocol, addressFamily, count: 1 });
  }
}

function sortedCounts(counts: Map<string, MeetingCandidateCount>): MeetingCandidateCount[] {
  return [...counts.values()].sort((left, right) =>
    left.type.localeCompare(right.type) ||
    left.protocol.localeCompare(right.protocol) ||
    left.addressFamily.localeCompare(right.addressFamily));
}

const PAIR_COUNTERS = ['requestsSent', 'responsesReceived', 'bytesSent', 'bytesReceived', 'packetsSent', 'packetsReceived'] as const;

function pairWasTried(entry: StatsEntry): boolean {
  if (entry.selected === true || entry.nominated === true) return true;
  if (entry.state === 'in-progress' || entry.state === 'succeeded' || entry.state === 'failed') return true;
  return PAIR_COUNTERS.some((key) => {
    const value = entry[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  });
}

function statsEntries(report: unknown): StatsEntry[] {
  if (typeof report !== 'object' || report === null) return [];
  const entries: StatsEntry[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'object' && value !== null) entries.push(value as StatsEntry);
  };
  const candidate = report as { forEach?: (callback: (value: unknown) => void) => void; values?: () => Iterable<unknown> };
  if (typeof candidate.forEach === 'function') {
    candidate.forEach(push);
    return entries;
  }
  if (typeof candidate.values === 'function') {
    for (const value of candidate.values()) push(value);
  }
  return entries;
}

/** Reads getStats() without letting a browser that never answers hold the report back. */
function readReport(pc: RTCPeerConnection): Promise<unknown> {
  if (typeof pc.getStats !== 'function') return Promise.resolve(undefined);
  let request: Promise<unknown>;
  try {
    request = Promise.resolve(pc.getStats());
  } catch {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), MEDIA_DIAGNOSTICS_TIMEOUT_MS);
    request.then((value) => finish(value), () => finish(undefined));
  });
}

export class MediaLink {
  private readonly pc: RTCPeerConnection;
  private readonly events: MediaLinkEvents;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private negotiated = false;
  private negotiatedAt: number | undefined;
  private everConnected = false;
  private ended = false;
  private failed = false;
  private readonly waits = new Set<() => void>();
  private readonly listener = (): void => { this.changed(); };

  constructor(pc: RTCPeerConnection, events: MediaLinkEvents) {
    this.pc = pc;
    this.events = events;
    if (pc.connectionState === 'connected') this.everConnected = true;
    pc.addEventListener?.('connectionstatechange', this.listener);
  }

  /** The descriptions were exchanged: from now on the connection has to come up. */
  expect(): void {
    if (this.ended || !this.observable()) return;
    this.negotiated = true;
    this.negotiatedAt = Date.now();
    if (!this.failed && !this.isConnected()) this.startTimer(MEDIA_CONNECT_MS);
  }

  /**
   * Resolves once a negotiated connection is up or no longer watched. A lost
   * one stays unready until it is replaced: the service holds a change of a
   * session back while its connection is down.
   */
  ready(): Promise<void> {
    if (!this.negotiated || this.ended || (this.isConnected() && !this.failed)) return Promise.resolve();
    return new Promise((resolve) => { this.waits.add(resolve); });
  }

  /** Ends the watch: the connection is replaced or closed. */
  stop(): void {
    this.ended = true;
    this.unwatch();
    this.settle();
  }

  private unwatch(): void {
    this.clearTimer();
    this.pc.removeEventListener?.('connectionstatechange', this.listener);
  }

  /** A browser that does not name the state is not judged by it. */
  private observable(): boolean {
    return typeof this.pc.connectionState === 'string';
  }

  private isConnected(): boolean {
    return this.pc.connectionState === 'connected';
  }

  private changed(): void {
    switch (this.pc.connectionState) {
      case 'connected':
        this.everConnected = true;
        this.clearTimer();
        this.settle();
        this.events.onConnected();
        return;
      case 'disconnected':
        this.startTimer(MEDIA_INTERRUPTION_MS);
        return;
      case 'failed':
        this.lost();
        return;
      default:
        // 'new', 'connecting' and 'closed' leave a running limit as it is.
    }
  }

  private lost(): void {
    this.failed = true;
    this.unwatch();
    this.events.onLost(this.diagnose());
  }

  private diagnose(): Promise<MeetingMediaDiagnostics> {
    const connectionState = typeof this.pc.connectionState === 'string' ? this.pc.connectionState : 'unknown';
    const iceConnectionState = typeof this.pc.iceConnectionState === 'string' ? this.pc.iceConnectionState : 'unknown';
    const negotiationAgeMs = this.negotiatedAt === undefined ? null : Math.max(0, Date.now() - this.negotiatedAt);
    const base: MeetingMediaDiagnostics = {
      everConnected: this.everConnected || connectionState === 'connected',
      connectionState,
      iceConnectionState,
      negotiationAgeMs,
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    };
    return readReport(this.pc).then((report) => {
      const entries = statsEntries(report);
      if (entries.length === 0) return base;
      const local = new Map<string, MeetingCandidateCount>();
      const remote = new Map<string, MeetingCandidateCount>();
      let pairTried = false;
      for (const entry of entries) {
        if (entry.type === 'local-candidate') {
          addCandidate(local, entry);
        } else if (entry.type === 'remote-candidate') {
          addCandidate(remote, entry);
        } else if (entry.type === 'candidate-pair' && pairWasTried(entry)) {
          pairTried = true;
        }
      }
      return {
        ...base,
        localCandidates: sortedCounts(local),
        remoteCandidates: sortedCounts(remote),
        pairTried,
      };
    });
  }

  private startTimer(limit: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.lost(); }, limit);
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private settle(): void {
    for (const resolve of this.waits) resolve();
    this.waits.clear();
  }
}
