import type * as Crypto from "node:crypto";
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

function addCertificate(add: AddStats, der: ArrayBuffer) {
  const bytes = Buffer.from(der);
  // Loading node:crypto is slow, and most connections never need it.
  const { createHash } = require("node:crypto") as typeof Crypto;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const fingerprint = digest.toUpperCase().replace(/..(?=.)/g, "$&:");
  return add("certificate", `certificate:${fingerprint}`, {
    fingerprint,
    fingerprintAlgorithm: "sha-256",
    base64Certificate: bytes.toString("base64"),
  });
}

function addLocalCertificate(add: AddStats, certificate: RTCCertificate | undefined) {
  const material = getCertificateMaterial(certificate);
  return material && addCertificate(add, certificatePemToArrayBuffer(material.certificatePem));
}

function negotiatedDtlsRole(pc: RTCPeerConnection): "client" | "server" | "unknown" {
  const local = pc._localDescription;
  const answer = local?.type === "offer" ? pc._remoteDescription : local;
  const setup = answer?.type !== "offer" && answer?.sdp.match(/^a=setup:(active|passive)/m)?.[1];
  if (!setup) return "unknown";
  return (setup === "active") === (answer === local) ? "client" : "server";
}

function addTransport(add: AddStats, pc: RTCPeerConnection) {
  const dtls = pc._sctpTransport?.transport;
  if (!dtls) return;
  const ice = dtls.iceTransport;
  for (const candidate of ice.getLocalCandidates()) addCandidate(add, "local", candidate);
  for (const candidate of ice.getRemoteCandidates()) addCandidate(add, "remote", candidate);

  const pair = ice.getSelectedCandidatePair();
  let selectedCandidatePairId: string | undefined;
  const traffic = pc._closed ? null : pc._native?.transportStats();
  const parameters = dtls._parameters();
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
    // Like browsers, tell the role of an offerer before the answer sets the attribute.
    iceRole:
      ice.role === "unknown" && pc._localDescription?.type === "offer" ? "controlling" : ice.role,
    iceLocalUsernameFragment: ice.getLocalParameters()?.usernameFragment,
    selectedCandidatePairId,
    selectedCandidatePairChanges: ice._selectedPairChanges,
    dtlsRole: parameters?.role ?? negotiatedDtlsRole(pc),
    tlsVersion: parameters?.version.toString(16).toUpperCase().padStart(4, "0"),
    dtlsCipher: parameters?.cipher,
    localCertificateId: addLocalCertificate(add, pc._nativeCertificates?.[0]),
    remoteCertificateId: parameters && addCertificate(add, parameters.remoteCertificate),
    ...traffic,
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
