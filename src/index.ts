import { importCertificate, RTCCertificate } from "./certificate";
import { RTCDataChannel } from "./data-channel";
import { RTCError } from "./errors";
import {
  RTCDataChannelEvent,
  RTCErrorEvent,
  RTCPeerConnectionIceErrorEvent,
  RTCPeerConnectionIceEvent,
} from "./events";
import {
  configurePeerConnection,
  getRemoteFingerprint,
  IceUdpMuxListener,
  setLocalIceCredentials,
} from "./nonstandard";
import { RTCPeerConnection } from "./peer-connection";
import { RTCIceCandidate, RTCIceCandidatePair, RTCSessionDescription } from "./sdp";
import { RTCStatsReport } from "./stats";
import { RTCDtlsTransport, RTCIceTransport, RTCSctpTransport } from "./transports";

export {
  RTCCertificate,
  RTCDataChannel,
  RTCDataChannelEvent,
  RTCDtlsTransport,
  RTCError,
  RTCErrorEvent,
  RTCIceCandidate,
  RTCIceCandidatePair,
  RTCIceTransport,
  RTCPeerConnection,
  RTCPeerConnectionIceErrorEvent,
  RTCPeerConnectionIceEvent,
  RTCSctpTransport,
  RTCSessionDescription,
  RTCStatsReport,
};

// Web IDL interfaces name themselves in Object.prototype.toString().
for (const [name, type] of Object.entries({
  RTCCertificate,
  RTCDataChannel,
  RTCDataChannelEvent,
  RTCDtlsTransport,
  RTCErrorEvent,
  RTCIceCandidate,
  RTCIceCandidatePair,
  RTCIceTransport,
  RTCPeerConnection,
  RTCPeerConnectionIceErrorEvent,
  RTCPeerConnectionIceEvent,
  RTCSctpTransport,
  RTCSessionDescription,
  RTCStatsReport,
})) {
  Object.defineProperty(type.prototype, Symbol.toStringTag, {
    value: name,
    configurable: true,
  });
  // Web IDL members are enumerable, unlike those of a class.
  for (const [key, member] of Object.entries(Object.getOwnPropertyDescriptors(type.prototype))) {
    if (key === "constructor" || key.startsWith("_")) continue;
    Object.defineProperty(type.prototype, key, { ...member, enumerable: true });
  }
}

// Nonstandard libdatachannel extensions; see docs/nonstandard.md.
export const nonstandard = {
  IceUdpMuxListener,
  configurePeerConnection,
  setLocalIceCredentials,
  getRemoteFingerprint,
  importCertificate,
};
