import { importCertificate, RTCCertificate } from "./certificate";
import { RTCDataChannel } from "./data-channel";
import { RTCError } from "./errors";
import {
  RTCDataChannelEvent,
  RTCErrorEvent,
  RTCPeerConnectionIceErrorEvent,
  RTCPeerConnectionIceEvent,
  SimpleEvent,
  SimpleEventTarget,
  SimpleMessageEvent,
} from "./events";
import { native } from "./native/binding";
import {
  configurePeerConnection,
  getRemoteFingerprint,
  IceUdpMuxListener,
  setLocalIceCredentials,
} from "./nonstandard";
import { RTCPeerConnection } from "./peer-connection";
import { RTCIceCandidate, RTCIceCandidatePair, RTCSessionDescription } from "./sdp";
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
  SimpleEvent as Event,
  SimpleEventTarget as EventTarget,
  SimpleMessageEvent as MessageEvent,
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
})) {
  Object.defineProperty(type.prototype, Symbol.toStringTag, {
    value: name,
    configurable: true,
  });
}

// Nonstandard libdatachannel extensions; see docs/nonstandard.md.
export const nonstandard = {
  IceUdpMuxListener,
  configurePeerConnection,
  setLocalIceCredentials,
  getRemoteFingerprint,
  importCertificate,
  native,
};
