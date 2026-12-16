// What the browser reports about a peer connection, read into the totals a
// sample is made from.

/**
 * The state of a call's media at one moment: totals since it began, and the
 * measures that have no total. `rtt` is undefined until the browser knows.
 */
export interface MediaStats {
  timestamp: number;
  bytesReceived: number;
  bytesSent: number;
  packetsReceived: number;
  packetsSent: number;
  packetsLost: number;
  /** In milliseconds. */
  jitter: number;
  /** In milliseconds. */
  rtt: number | undefined;
  codecName: string;
  /** The local address of the ICE pair in use, where the browser reports one. */
  localAddress?: string | undefined;
  /** The remote address of the ICE pair in use, where the browser reports one. */
  remoteAddress?: string | undefined;
}

// The members read here, of whichever kind of entry has them.
interface StatsEntry {
  id: string;
  type: string;
  timestamp: number;
  kind?: string;
  codecId?: string;
  mimeType?: string;
  ssrc?: number;
  localId?: string;
  remoteId?: string;
  jitter?: number;
  packetsLost?: number;
  packetsReceived?: number;
  packetsSent?: number;
  bytesReceived?: number;
  bytesSent?: number;
  roundTripTime?: number;
  currentRoundTripTime?: number;
  selectedCandidatePairId?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  address?: string;
  /** The deprecated spelling of `address`, which older browsers report. */
  ip?: string;
  nominated?: boolean;
  selected?: boolean;
  state?: string;
  candidateType?: string;
  deleted?: boolean;
  networkType?: string;
  port?: number;
  priority?: number;
  protocol?: string;
  relatedAddress?: string | null;
  relatedPort?: number | null;
  tcpType?: string | null;
  transportId?: string;
  usernameFragment?: string;
}

/**
 * An ICE candidate as the preflight report carries it: the browser's own
 * entry, with 's field spellings (`local-candidate` and
 * `remote-candidate` types among them).
 */
export interface PreflightIceCandidate {
  id: string;
  timestamp: number;
  type: 'local-candidate' | 'remote-candidate';
  address: string | undefined;
  candidateType: string | undefined;
  deleted: boolean | undefined;
  ip: string | undefined;
  isRemote: boolean;
  networkType: string | undefined;
  port: number | undefined;
  priority: number | undefined;
  protocol: string | undefined;
  relatedAddress: string | null | undefined;
  relatedPort: number | null | undefined;
  tcpType: string | null | undefined;
  transportId: string | undefined;
  usernameFragment: string | undefined;
}

/** The ICE statistics of a peer connection, in 's preflight report shape. */
export interface HarvestedIceStats {
  iceCandidateStats: PreflightIceCandidate[];
  selectedIceCandidatePairStats: { localCandidate: PreflightIceCandidate; remoteCandidate: PreflightIceCandidate } | null;
  /** Whether the selected pair's local candidate is a relay, which a TURN server was needed for. */
  isTurnRequired: boolean;
}

function asIceCandidate(entry: StatsEntry): PreflightIceCandidate {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    type: entry.type as PreflightIceCandidate['type'],
    address: entry.address ?? entry.ip,
    candidateType: entry.candidateType,
    deleted: entry.deleted,
    ip: entry.address ?? entry.ip,
    isRemote: entry.type === 'remote-candidate',
    networkType: entry.networkType,
    port: entry.port,
    priority: entry.priority,
    protocol: entry.protocol,
    relatedAddress: entry.relatedAddress ?? null,
    relatedPort: entry.relatedPort ?? null,
    tcpType: entry.tcpType ?? null,
    transportId: entry.transportId,
    usernameFragment: entry.usernameFragment,
  };
}

/**
 * Reads the ICE statistics of a peer connection in one sweep. The selected
 * pair is the transport entry's choice where the browser reports one, else
 * the succeeded nominated pair, as the samples read it.
 */
export async function harvestIceStats(connection: RTCPeerConnection): Promise<HarvestedIceStats> {
  const report = (await connection.getStats()) as unknown as ReadonlyMap<string, StatsEntry>;
  const entries = [...report.values()];
  const candidates = new Map(
    entries
      .filter((entry) => entry.type === 'local-candidate' || entry.type === 'remote-candidate')
      .map((entry) => [entry.id, entry]),
  );
  const pair = selectedPairOf(report, entries);
  const local = candidates.get(pair?.localCandidateId ?? '');
  const remote = candidates.get(pair?.remoteCandidateId ?? '');

  return {
    iceCandidateStats: [...candidates.values()].map(asIceCandidate),
    selectedIceCandidatePairStats:
      local !== undefined && remote !== undefined
        ? { localCandidate: asIceCandidate(local), remoteCandidate: asIceCandidate(remote) }
        : null,
    isTurnRequired: local?.candidateType === 'relay',
  };
}

// The pair the browser has chosen: the transport entry's selection where it
// reports one, else the succeeded nominated pair, as the samples read it.
function selectedPairOf(report: ReadonlyMap<string, StatsEntry>, entries: StatsEntry[]): StatsEntry | undefined {
  const selectedId = entries.filter((entry) => entry.type === 'transport').at(-1)?.selectedCandidatePairId;
  if (selectedId !== undefined) {
    const chosen = report.get(selectedId);
    if (chosen !== undefined) {
      return chosen;
    }
  }

  return entries.find((entry) => entry.type === 'candidate-pair' && (entry.selected || (entry.nominated && entry.state === 'succeeded')));
}

const SECOND = 1_000;

/**
 * Reads the statistics of a peer connection. A browser leaves entries out
 * until there is something to report, so every counter starts at 0.
 */
export async function readStats(connection: RTCPeerConnection): Promise<MediaStats> {
  const report = (await connection.getStats()) as unknown as ReadonlyMap<string, StatsEntry>;
  const entries = [...report.values()];
  // The newest entry of a kind: after a renegotiation the browser can keep
  // the old one's counters beside the new one's, and only the new one
  // counts. One sweep stamps the entries it updates with the same time, so
  // of two that tie, the later read is the newer entry.
  const audio = (type: string): StatsEntry | undefined => {
    let newest: StatsEntry | undefined;
    for (const entry of entries) {
      if (entry.type === type && (entry.kind === undefined || entry.kind === 'audio')) {
        if (newest === undefined || entry.timestamp >= newest.timestamp) {
          newest = entry;
        }
      }
    }
    return newest;
  };

  const inbound = audio('inbound-rtp');
  const outbound = audio('outbound-rtp');

  return {
    timestamp: timestampOf(outbound, inbound, entries),
    bytesReceived: count(inbound, 'bytesReceived'),
    bytesSent: count(outbound, 'bytesSent'),
    packetsReceived: count(inbound, 'packetsReceived'),
    packetsSent: count(outbound, 'packetsSent'),
    packetsLost: count(inbound, 'packetsLost'),
    jitter: jitterOf(inbound),
    rtt: roundTrip(report, entries, outbound),
    codecName: codecOf(report, outbound, inbound),
    ...addressesOf(report, entries),
  };
}

// A counter the entry may not have, read as zero.
function count(
  entry: StatsEntry | undefined,
  key: 'bytesReceived' | 'bytesSent' | 'packetsReceived' | 'packetsSent' | 'packetsLost',
): number {
  return entry?.[key] ?? 0;
}

function jitterOf(entry: StatsEntry | undefined): number {
  return (entry?.jitter ?? 0) * SECOND;
}

function timestampOf(outbound: StatsEntry | undefined, inbound: StatsEntry | undefined, entries: StatsEntry[]): number {
  return outbound?.timestamp ?? inbound?.timestamp ?? entries[0]?.timestamp ?? Date.now();
}

function codecOf(report: ReadonlyMap<string, StatsEntry>, outbound: StatsEntry | undefined, inbound: StatsEntry | undefined): string {
  const codec = report.get(outbound?.codecId ?? inbound?.codecId ?? '');
  return codec?.mimeType?.split('/').at(-1)?.toLowerCase() ?? '';
}

// The round trip the far side's RTCP reports measured, or else the one ICE
// measured on the pair of addresses in use.
function roundTrip(
  report: ReadonlyMap<string, StatsEntry>,
  entries: StatsEntry[],
  outbound: StatsEntry | undefined,
): number | undefined {
  const remotes = entries.filter(
    (entry) => entry.type === 'remote-inbound-rtp' && (entry.kind === undefined || entry.kind === 'audio'),
  );
  // Remote-inbound entries describe an outbound stream. After renegotiation,
  // prefer the one associated with the current outbound RTP entry, by its
  // explicit IDs or SSRC. Without an association, the newest timestamp wins;
  // a tie goes to the later entry, as it does for the RTP counters above.
  const associated = remotes.filter(
    (entry) =>
      entry.id === outbound?.remoteId ||
      (entry.localId !== undefined && entry.localId === outbound?.id) ||
      (outbound?.ssrc !== undefined && entry.ssrc === outbound.ssrc),
  );
  const remote = (associated.length > 0 ? associated : remotes).reduce<StatsEntry | undefined>(
    (newest, entry) => (newest === undefined || entry.timestamp >= newest.timestamp ? entry : newest),
    undefined,
  );
  // Select the entry before reading its RTT: a stale entry must not supply a
  // value when the current one has none, so the caller can carry forward the
  // last current value or use the selected ICE pair instead.
  if (remote?.roundTripTime) {
    return remote.roundTripTime * SECOND;
  }

  const selected = entries.find((entry) => entry.type === 'transport')?.selectedCandidatePairId;
  const pair =
    (selected === undefined ? undefined : report.get(selected)) ??
    entries.find(
      (entry) => entry.type === 'candidate-pair' && (entry.selected || (entry.nominated && entry.state === 'succeeded')),
    );

  return pair?.currentRoundTripTime === undefined ? undefined : pair.currentRoundTripTime * SECOND;
}

// The addresses of the pair of ICE in use, as 's samples carry them:
// the transport last reported names the pair it selected, and the pair names
// its two candidates. Where the browser has chosen no pair yet, a sample
// carries no addresses at all. `ip` is the deprecated spelling of `address`.
function addressesOf(
  report: ReadonlyMap<string, StatsEntry>,
  entries: StatsEntry[],
): { localAddress?: string | undefined; remoteAddress?: string | undefined } {
  const transportId = entries.filter((entry) => entry.type === 'transport').at(-1)?.id;
  const selectedId = transportId === undefined ? undefined : report.get(transportId)?.selectedCandidatePairId;
  const pair = selectedId === undefined ? undefined : report.get(selectedId);
  if (pair === undefined) {
    return {};
  }

  const addressOf = (id: string | undefined): string | undefined => {
    const candidate = id === undefined ? undefined : report.get(id);
    return candidate?.address || candidate?.ip;
  };

  return {
    localAddress: addressOf(pair.localCandidateId),
    remoteAddress: addressOf(pair.remoteCandidateId),
  };
}

/**
 * The mean opinion score of a call, 1 to about 4.5: how a listener would
 * grade it, estimated from its delay and its loss with the simplified
 * E-model (ITU-T G.107). Null when a measure is missing.
 *
 * @param rtt - milliseconds
 * @param jitter - milliseconds
 * @param lossPercent - packets lost, 0 to 100
 */
export function meanOpinionScore(rtt: number | undefined, jitter: number, lossPercent: number): number | null {
  if (![rtt, jitter, lossPercent].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    return null;
  }

  const delay = (rtt as number) + jitter * 2 + 10;
  const base = 94.768;
  let rating = 0;
  if (delay < 160) {
    rating = base - delay / 40;
  } else if (delay < 1_000) {
    rating = base - (delay - 120) / 10;
  }

  rating = lossPercent <= rating / 2.5 ? Math.max(rating - lossPercent * 2.5, 6.52) : 0;

  return 1 + 0.035 * rating + 0.000007 * rating * (rating - 60) * (100 - rating);
}
