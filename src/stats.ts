import type { RTCCertificate } from "./certificate";
import { certificatePemToArrayBuffer, getCertificateMaterial } from "./certificate";
import { kInternalConstruct } from "./errors";
import type { RTCPeerConnection } from "./peer-connection";
import type { RTCIceCandidate } from "./sdp";

interface Stats {
  id: string;
  type: string;
  timestamp: number;
  [member: string]: unknown;
}

// A read-only maplike keyed by the id of each entry.
export class RTCStatsReport {
  readonly #entries: Map<string, Stats>;

  constructor(token: unknown, entries: Map<string, Stats>) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    this.#entries = entries;
  }

  get size() {
    return this.#entries.size;
  }

  get(id: string) {
    return this.#entries.get(String(id));
  }

  has(id: string) {
    return this.#entries.has(String(id));
  }

  keys() {
    return this.#entries.keys();
  }

  values() {
    return this.#entries.values();
  }

  entries() {
    return this.#entries.entries();
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(callback: (stats: Stats, id: string, report: RTCStatsReport) => void, thisArg?: unknown) {
    this.#entries.forEach((stats, id) => {
      callback.call(thisArg, stats, id, this);
    });
  }
}

type AddStats = (type: string, id: string, members: Record<string, unknown>) => string;

// Members without a value are left out, as the statistics API requires.
function addCandidate(add: AddStats, side: "local" | "remote", candidate: RTCIceCandidate) {
  const { address, port, protocol, type } = candidate;
  return add(`${side}-candidate`, `${side}:${protocol}:${type}:${address ?? ""}:${port}`, {
    transportId: "transport",
    address,
    port,
    protocol,
    candidateType: type,
    priority: candidate.priority,
    foundation: candidate.foundation,
    relatedAddress: candidate.relatedAddress,
    relatedPort: candidate.relatedPort,
    usernameFragment: candidate.usernameFragment,
    tcpType: candidate.tcpType,
  });
}

function addCertificate(add: AddStats, certificate: RTCCertificate | undefined) {
  const material = getCertificateMaterial(certificate);
  const fingerprint = certificate?.getFingerprints()[0];
  if (!material || !fingerprint) return undefined;
  return add("certificate", `certificate:${fingerprint.value}`, {
    fingerprint: fingerprint.value,
    fingerprintAlgorithm: fingerprint.algorithm,
    base64Certificate: Buffer.from(certificatePemToArrayBuffer(material.certificatePem)).toString(
      "base64",
    ),
  });
}

function addTransport(add: AddStats, pc: RTCPeerConnection) {
  const dtls = pc._sctpTransport?.transport;
  if (!dtls) return;
  const ice = dtls.iceTransport;
  for (const candidate of ice.getLocalCandidates()) addCandidate(add, "local", candidate);
  for (const candidate of ice.getRemoteCandidates()) addCandidate(add, "remote", candidate);

  const pair = ice.getSelectedCandidatePair();
  let selectedCandidatePairId: string | undefined;
  if (pair) {
    const localCandidateId = addCandidate(add, "local", pair.local);
    const remoteCandidateId = addCandidate(add, "remote", pair.remote);
    selectedCandidatePairId = add("candidate-pair", `${localCandidateId}-${remoteCandidateId}`, {
      transportId: "transport",
      localCandidateId,
      remoteCandidateId,
      state: ice.state === "failed" ? "failed" : "succeeded",
      nominated: ice.state === "completed" ? true : undefined,
    });
  }

  add("transport", "transport", {
    dtlsState: dtls.state,
    iceState: ice.state,
    iceRole: ice.role,
    iceLocalUsernameFragment: ice.getLocalParameters()?.usernameFragment,
    selectedCandidatePairId,
    localCertificateId: addCertificate(add, pc._nativeCertificates?.[0]),
  });
}

export function collectStats(pc: RTCPeerConnection): RTCStatsReport {
  const entries = new Map<string, Stats>();
  const timestamp = performance.timeOrigin + performance.now();
  const add: AddStats = (type, id, members) => {
    const stats: Stats = { id, type, timestamp };
    for (const [name, value] of Object.entries(members)) {
      if (value !== undefined && value !== null) stats[name] = value;
    }
    entries.set(id, stats);
    return id;
  };

  add("peer-connection", "peer-connection", {
    dataChannelsOpened: pc._dataChannelsOpened,
    dataChannelsClosed: pc._dataChannelsClosed,
  });
  addTransport(add, pc);
  for (const [bindingId, channel] of pc._channels) {
    add("data-channel", `data-channel:${bindingId}`, {
      label: channel.label,
      protocol: channel.protocol,
      dataChannelIdentifier: channel.id,
      state: channel.readyState,
      messagesSent: channel._messagesSent,
      bytesSent: channel._bytesSent,
      messagesReceived: channel._messagesReceived,
      bytesReceived: channel._bytesReceived,
    });
  }
  return new RTCStatsReport(kInternalConstruct, entries);
}
