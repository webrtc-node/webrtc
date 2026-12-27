import {
  INITIAL_SCTP_MAX_MESSAGE_SIZE,
  LIBDATACHANNEL_SCTP_MAX_CHANNELS,
  MAX_REMOTE_ICE_CANDIDATES,
} from "./constants";
import { kInternalConstruct } from "./errors";
import { defineEventHandlers, makeEvent, SimpleEventTarget } from "./events";
import type { NativeCandidatePair, NativeDtlsParameters } from "./native/binding";
import type { RTCPeerConnection } from "./peer-connection";
import {
  firstIceParameters,
  RTCIceCandidate,
  RTCIceCandidatePair,
  setCandidateFields,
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

const iceTransportEvents = ["statechange", "gatheringstatechange", "selectedcandidatepairchange"];
const dtlsTransportEvents = ["statechange", "error"];
const sctpTransportEvents = ["statechange"];

function watchTransportEvents(
  target: RTCIceTransport | RTCDtlsTransport | RTCSctpTransport,
  types: string[],
) {
  const peer = target._pc;
  target._watchEventHandlers(() => {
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
  #selection: {
    pair: NativeCandidatePair;
    localUfrag: string;
    remoteUfrag: string;
    key: string;
  } | null = null;
  #signaled = new Map<string, Set<string>>();
  _selectedPairChanges = 0;
  _retired = false;
  declare onstatechange: EventHandler;
  declare ongatheringstatechange: EventHandler;
  declare onselectedcandidatepairchange: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    watchTransportEvents(this, iceTransportEvents);
  }

  get role(): RTCIceRole {
    if (this._retired) return "unknown";
    return this._pc._iceRole;
  }

  get component(): RTCIceComponent {
    return "rtp";
  }

  get state(): RTCIceTransportState {
    if (this._pc._closed || this._retired) return "closed";
    return this._pc.iceConnectionState;
  }

  get gatheringState(): RTCIceGatheringState {
    if (this._retired) return "new";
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
    if (this._retired) return [];
    return this._pc._localIceCandidates.map((candidate) => new RTCIceCandidate(candidate.toJSON()));
  }

  getRemoteCandidates(): RTCIceCandidate[] {
    if (this._retired) return [];
    return this._pc._remoteIceCandidates
      .map((candidate) => new RTCIceCandidate(candidate.toJSON()))
      .filter((c) => c.type !== "prflx");
  }

  getSelectedCandidatePair(): RTCIceCandidatePair | null {
    if (this.state === "new" || this.state === "closed" || !this.#selection) return null;
    const { pair, localUfrag, remoteUfrag } = this.#selection;
    const local = new RTCIceCandidate({ ...pair.local, usernameFragment: localUfrag });
    const remote = new RTCIceCandidate({ ...pair.remote, usernameFragment: remoteUfrag });
    for (const [candidate, native] of [
      [local, pair.local],
      [remote, pair.remote],
    ] as const) {
      setCandidateFields(candidate, {
        protocol: native.protocol ?? candidate.protocol,
        foundation: native.foundation ?? candidate.foundation,
        component:
          native.component === 1 ? "rtp" : native.component === 2 ? "rtcp" : candidate.component,
        address: native.address ?? candidate.address,
        port: native.port ?? candidate.port,
        priority: native.priority ?? candidate.priority,
      });
    }
    if (pair.remote.peerReflexive || remote.type === "prflx") {
      const known = remote.address && this.#signaled.get(remoteUfrag)?.has(remote.address);
      setCandidateFields(remote, {
        candidate: "",
        type: "prflx",
        relatedAddress: null,
        address: known ? remote.address : null,
      });
    }
    return new RTCIceCandidatePair(kInternalConstruct, local, remote);
  }

  _rememberSignaledAddress(candidate: RTCIceCandidate) {
    const generation = candidate.usernameFragment ?? this.getRemoteParameters()?.usernameFragment;
    if (!generation || !candidate.address) return;
    let addresses = this.#signaled.get(generation);
    if (!addresses) this.#signaled.set(generation, (addresses = new Set()));
    if (addresses.size < MAX_REMOTE_ICE_CANDIDATES) addresses.add(candidate.address);
  }

  _retainRemoteGeneration() {
    const generations = [
      this.getRemoteParameters()?.usernameFragment,
      firstIceParameters(this._pc._currentRemoteDescription)?.usernameFragment,
    ];
    for (const key of this.#signaled.keys())
      if (!generations.includes(key)) this.#signaled.delete(key);
  }

  _select(pair: NativeCandidatePair | null, localUfrag = "", remoteUfrag = "") {
    const key =
      pair &&
      JSON.stringify([
        localUfrag,
        remoteUfrag,
        pair.local.sdpMid,
        pair.local.candidate,
        pair.remote.sdpMid,
        pair.remote.candidate,
      ]);
    if ((this.#selection?.key ?? null) === key) return false;
    this.#selection =
      pair && key
        ? {
            pair: { local: { ...pair.local }, remote: { ...pair.remote } },
            localUfrag,
            remoteUfrag,
            key,
          }
        : null;
    if (this.#selection) this._selectedPairChanges++;
    return true;
  }

  getLocalParameters(): ReturnType<typeof firstIceParameters> {
    if (this._retired) return null;
    return firstIceParameters(this._pc._localDescription);
  }

  getRemoteParameters(): ReturnType<typeof firstIceParameters> {
    if (this._retired) return null;
    return firstIceParameters(this._pc._remoteDescription);
  }

  _dispatchChanges(pairChanged: boolean, stateChanged: boolean) {
    if (pairChanged && !this._pc._closed)
      this.dispatchEvent(makeEvent("selectedcandidatepairchange"));
    if (stateChanged && !this._pc._closed) this.dispatchEvent(makeEvent("statechange"));
  }
}

export class RTCDtlsTransport extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  iceTransport: RTCIceTransport;
  // The association can be known before the connection state is reported.
  _carriesAssociation = false;
  _retired = false;
  #dispatchedState: RTCDtlsTransportState = "new";
  #parameters: NativeDtlsParameters | null = null;
  declare onstatechange: EventHandler;
  declare onerror: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this.iceTransport = new RTCIceTransport(kInternalConstruct, peerConnection);
    watchTransportEvents(this, dtlsTransportEvents);
  }

  get state(): RTCDtlsTransportState {
    if (this._pc._closed || this._retired || this._pc._remoteTransportClosed) return "closed";
    if (this._pc.connectionState === "connected" || this._carriesAssociation) return "connected";
    if (this._pc.connectionState === "failed") return "failed";
    if (!this._pc._localDescription || !this._pc._remoteDescription) return "new";
    return "connecting";
  }

  _dispatchStateChange() {
    const { state } = this;
    if (this._pc._closed || state === this.#dispatchedState) return;
    this.#dispatchedState = state;
    this.dispatchEvent(makeEvent("statechange"));
  }

  getRemoteCertificates(): ArrayBuffer[] {
    const { remoteCertificate } = this._parameters() ?? {};
    // Callers own the buffer they get.
    return remoteCertificate ? [remoteCertificate.slice(0)] : [];
  }

  // They stay the same for the lifetime of the DTLS connection.
  _parameters(): NativeDtlsParameters | null {
    if (this.state !== "connected") return null;
    this.#parameters ??= this._pc._native?.dtlsParameters() ?? null;
    return this.#parameters;
  }
}

export class RTCSctpTransport extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  _transport: RTCDtlsTransport;
  _state: RTCSctpTransportState;
  _maxMessageSize: number;
  _maxChannels: number | null;
  declare onstatechange: EventHandler;

  constructor(token: unknown, peerConnection: RTCPeerConnection) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this._transport = new RTCDtlsTransport(kInternalConstruct, peerConnection);
    this._state = "connecting";
    this._maxMessageSize = INITIAL_SCTP_MAX_MESSAGE_SIZE;
    this._maxChannels = null;
    watchTransportEvents(this, sctpTransportEvents);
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

  // The peer connection can negotiate another transport, so this one no longer follows it.
  _retire(): void {
    const { transport } = this;
    transport._retired = true;
    transport.iceTransport._retired = true;
    this._setState("closed");
    transport._dispatchStateChange();
    transport.iceTransport._dispatchChanges(false, true);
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

defineEventHandlers(RTCIceTransport, iceTransportEvents);
defineEventHandlers(RTCDtlsTransport, dtlsTransportEvents);
defineEventHandlers(RTCSctpTransport, sctpTransportEvents);
