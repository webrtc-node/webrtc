import { certificatePemToArrayBuffer, getCertificateMaterial } from "./certificate";
import { INITIAL_SCTP_MAX_MESSAGE_SIZE, LIBDATACHANNEL_SCTP_MAX_CHANNELS } from "./constants";
import { kInternalConstruct } from "./errors";
import { makeEvent, SimpleEventTarget } from "./events";
import type { RTCPeerConnection } from "./peer-connection";
import {
  firstIceParameters,
  RTCIceCandidate,
  RTCIceCandidatePair,
  selectKnownCandidateByEndpoint,
} from "./sdp";
import type {
  RTCDtlsTransportState,
  RTCIceComponent,
  RTCIceGatheringState,
  RTCIceRole,
  RTCIceTransportState,
  RTCSctpTransportState,
} from "./types";

export type EventHandler = ((event: unknown) => unknown) | null;

function watchTransportEvents(
  target: RTCIceTransport | RTCDtlsTransport | RTCSctpTransport,
  types: string[],
) {
  const peer = target._pc;
  target._watchEventHandlers(types, () => {
    const sctp = peer._sctpTransport;
    const attached =
      target === sctp || target === sctp?.transport || target === sctp?.transport.iceTransport;
    peer._nativeEvents.retain(
      target,
      !peer._closed && attached && types.some((type) => target._hasEventConsumer(type)),
    );
  });
}

export class RTCIceTransport extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  _stateOverride: RTCIceTransportState | null;
  _connectionSequenceRequested: boolean;
  _connectionSequenceStarted: boolean;
  _connectionSequenceReplaying: boolean;
  onstatechange: EventHandler;
  ongatheringstatechange: EventHandler;
  onselectedcandidatepairchange: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this._stateOverride = null;
    this._connectionSequenceRequested = false;
    this._connectionSequenceStarted = false;
    this._connectionSequenceReplaying = false;
    this.onstatechange = null;
    this.ongatheringstatechange = null;
    this.onselectedcandidatepairchange = null;
    watchTransportEvents(this, [
      "statechange",
      "gatheringstatechange",
      "selectedcandidatepairchange",
    ]);
  }

  get role(): RTCIceRole {
    return this._pc._iceRole;
  }

  get component(): RTCIceComponent {
    return "rtp";
  }

  get state(): RTCIceTransportState {
    if (this._pc._closed) return "closed";
    return this._stateOverride || this._pc.iceConnectionState;
  }

  get gatheringState(): RTCIceGatheringState {
    const state = this._pc.iceGatheringState;
    if (
      state === "new" &&
      (this._pc._localIceCandidates.length > 0 ||
        this.state === "connected" ||
        this.state === "completed")
    ) {
      return "gathering";
    }
    return state;
  }

  getLocalCandidates(): RTCIceCandidate[] {
    return this._pc._localIceCandidates.map((candidate) => new RTCIceCandidate(candidate.toJSON()));
  }

  getRemoteCandidates(): RTCIceCandidate[] {
    return this._pc._remoteIceCandidates.map(
      (candidate) => new RTCIceCandidate(candidate.toJSON()),
    );
  }

  getSelectedCandidatePair(): RTCIceCandidatePair | null {
    if (!["connected", "completed"].includes(this.state)) return null;
    const localCandidates = this.getLocalCandidates();
    const remoteCandidates = this.getRemoteCandidates();
    const hasExplicitlyNegotiatedPeerTransport = Boolean(
      this._pc._hasExplicitlyNegotiatedDataTransport() &&
        this._pc._pairedPeer?._hasExplicitlyNegotiatedDataTransport(),
    );
    const hasJsVisibleRemoteCandidate =
      remoteCandidates.length > 0 ||
      this._pc._sameProcessIceCandidateExchange ||
      this._pc._explicitIceCandidateExchange ||
      hasExplicitlyNegotiatedPeerTransport;
    if (!hasJsVisibleRemoteCandidate) return null;
    const nativePair = this._pc._native?.selectedCandidatePair();
    if (nativePair?.local && nativePair?.remote) {
      const nativeLocal = new RTCIceCandidate(nativePair.local);
      const nativeRemote = new RTCIceCandidate(nativePair.remote);
      return new RTCIceCandidatePair(
        kInternalConstruct,
        selectKnownCandidateByEndpoint(localCandidates, nativeLocal, nativePair.local),
        selectKnownCandidateByEndpoint(remoteCandidates, nativeRemote, nativePair.remote),
      );
    }
    const pairedPeer = this._pc._pairedPeer;
    const pairedLocalCandidates =
      pairedPeer?._localIceCandidates?.map(
        (candidate) => new RTCIceCandidate(candidate.toJSON()),
      ) || [];
    const pairedRemoteCandidates =
      pairedPeer?._remoteIceCandidates?.map(
        (candidate) => new RTCIceCandidate(candidate.toJSON()),
      ) || [];
    const local = localCandidates[0] || pairedRemoteCandidates[0] || null;
    const remote = remoteCandidates[0] || pairedLocalCandidates[0] || null;
    if (!local || !remote) return null;
    return new RTCIceCandidatePair(kInternalConstruct, local, remote);
  }

  getLocalParameters(): ReturnType<typeof firstIceParameters> {
    return firstIceParameters(this._pc.localDescription);
  }

  getRemoteParameters(): ReturnType<typeof firstIceParameters> {
    return firstIceParameters(this._pc.remoteDescription);
  }

  _eventListenerAdded(type: string): void {
    if (type !== "statechange") return;
    this._connectionSequenceRequested = true;
    this._queueConnectedSequenceIfNeeded();
  }

  _handlePeerIceConnectionState(state: string): void {
    // Only replay checking for listeners that missed the native transition.
    if (state === "checking" && this._hasEventConsumer("statechange")) {
      this._connectionSequenceStarted = true;
    }
    if (this._connectionSequenceReplaying && (state === "connected" || state === "completed")) {
      return;
    }
    if ((state === "connected" || state === "completed") && this._queueConnectedSequenceIfNeeded())
      return;

    this._stateOverride = null;
    this.dispatchEvent(makeEvent("statechange"));
  }

  _queueConnectedSequenceIfNeeded(): boolean {
    if (
      !this._connectionSequenceRequested ||
      this._connectionSequenceStarted ||
      !this._pc._hasNegotiatedDataTransport() ||
      !["connected", "completed"].includes(this._pc.iceConnectionState)
    ) {
      return false;
    }
    this._connectionSequenceStarted = true;
    this._connectionSequenceReplaying = true;
    setTimeout(() => {
      if (this._pc._closed || this._stateOverride === "disconnected") return;
      this._stateOverride = "checking";
      this.dispatchEvent(makeEvent("statechange"));
      this._stateOverride = "connected";
      setTimeout(() => {
        if (this._pc._closed || this._stateOverride !== "connected") return;
        this.dispatchEvent(makeEvent("statechange"));
        this._connectionSequenceReplaying = false;
      }, 0);
    }, 0);
    return true;
  }

  _forceState(state: RTCIceTransportState, { dispatch = true }: { dispatch?: boolean } = {}): void {
    this._connectionSequenceStarted = true;
    this._stateOverride = state;
    if (dispatch) this.dispatchEvent(makeEvent("statechange"));
  }
}

export class RTCDtlsTransport extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  iceTransport: RTCIceTransport;
  onstatechange: EventHandler;
  onerror: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this.iceTransport = new RTCIceTransport(kInternalConstruct, peerConnection);
    this.onstatechange = null;
    this.onerror = null;
    watchTransportEvents(this, ["statechange", "error"]);
  }

  get state(): RTCDtlsTransportState {
    if (this._pc._closed || this._pc._remoteTransportClosed) return "closed";
    if (this._pc.connectionState === "connected" || this._pc._sctpTransport?._state === "connected")
      return "connected";
    if (this._pc.connectionState === "failed") return "failed";
    if (!this._pc.localDescription || !this._pc.remoteDescription) return "new";
    return "connecting";
  }

  getRemoteCertificates(): ArrayBuffer[] {
    if (this.state !== "connected") return [];
    const certificate = this._pc._pairedPeer?._nativeCertificates?.[0];
    const material = getCertificateMaterial(certificate);
    if (!material) return [];
    try {
      return [certificatePemToArrayBuffer(material.certificatePem)];
    } catch {
      return [];
    }
  }
}

export class RTCSctpTransport extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  _transport: RTCDtlsTransport;
  _state: RTCSctpTransportState;
  _maxMessageSize: number;
  _maxChannels: number | null;
  onstatechange: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this._transport = new RTCDtlsTransport(kInternalConstruct, peerConnection);
    this._state = "connecting";
    this._maxMessageSize = INITIAL_SCTP_MAX_MESSAGE_SIZE;
    this._maxChannels = null;
    this.onstatechange = null;
    watchTransportEvents(this, ["statechange"]);
  }

  get transport(): RTCDtlsTransport {
    return this._transport;
  }

  get state(): RTCSctpTransportState {
    return this._state;
  }

  get maxMessageSize(): number {
    return this._maxMessageSize;
  }

  get maxChannels(): number | null {
    if (this._maxChannels === null && this._state === "connected") {
      this._maxChannels = this._pc._currentSctpMaxChannels() || LIBDATACHANNEL_SCTP_MAX_CHANNELS;
    }
    return this._maxChannels;
  }

  _setState(state: RTCSctpTransportState): void {
    if (this._state === state) return;
    this._state = state;
    this.dispatchEvent(makeEvent("statechange"));
  }

  _setLimits({
    maxMessageSize,
    maxChannels,
  }: {
    maxMessageSize: number;
    maxChannels: number | null;
  }): void {
    this._maxMessageSize = maxMessageSize;
    this._maxChannels = maxChannels;
  }
}
