export type RTCDataChannelState = "connecting" | "open" | "closing" | "closed";
export type RTCSdpType = "offer" | "answer" | "pranswer" | "rollback";
export type RTCSctpTransportState = "connecting" | "connected" | "closed";
export type RTCDtlsTransportState = "new" | "connecting" | "connected" | "closed" | "failed";
export type RTCIceRole = "unknown" | "controlling" | "controlled";
export type RTCIceComponent = "rtp" | "rtcp";
export type RTCIceTransportState =
  "new" | "checking" | "connected" | "completed" | "disconnected" | "failed" | "closed";
export type RTCIceGathererState = "new" | "gathering" | "complete";
export type RTCIceGatheringState = "new" | "gathering" | "complete";
export type RTCIceConnectionState =
  "new" | "checking" | "connected" | "completed" | "disconnected" | "failed" | "closed";
export type RTCPeerConnectionState =
  "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
export type RTCSignalingState =
  | "stable"
  | "have-local-offer"
  | "have-remote-offer"
  | "have-local-pranswer"
  | "have-remote-pranswer"
  | "closed";
export type RTCIceTransportPolicy = "all" | "relay";
export type RTCBundlePolicy = "balanced" | "max-compat" | "max-bundle";
export type RTCRtcpMuxPolicy = "require";
export type RTCIceProtocol = "udp" | "tcp";
export type RTCIceCandidateType = "host" | "srflx" | "prflx" | "relay";
export type RTCIceTcpCandidateType = "active" | "passive" | "so";
export type BinaryType = "arraybuffer" | "blob";

export interface EventInit {
  bubbles?: boolean;
  cancelable?: boolean;
}

// The classes behind these three types are not exported at runtime. Create
// events with the global Event and MessageEvent.
export type { Event, EventTarget, MessageEvent };

declare class Event {
  protected constructor();
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly defaultPrevented: boolean;
  readonly target: EventTarget | null;
  readonly currentTarget: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
  composedPath(): EventTarget[];
}

export interface MessageEventInit<T = unknown> extends EventInit {
  data?: T;
  origin?: string;
  lastEventId?: string;
  source?: unknown;
  ports?: unknown[];
}

declare class MessageEvent<T = unknown> extends Event {
  readonly data: T;
  readonly origin: string;
  readonly lastEventId: string;
  readonly source: unknown | null;
  readonly ports: readonly unknown[];
}

export interface EventListenerObject<E extends Event = Event> {
  handleEvent(event: E): void;
}

export type EventListener<E extends Event = Event> = ((event: E) => void) | EventListenerObject<E>;

export interface EventListenerOptions {
  capture?: boolean;
}

export interface AddEventListenerOptions extends EventListenerOptions {
  once?: boolean;
  signal?: AbortSignal;
}

declare class EventTarget<Events extends Record<keyof Events, Event> = Record<string, Event>> {
  addEventListener<K extends keyof Events & string>(
    type: K,
    callback: EventListener<Events[K]> | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  addEventListener(
    type: string,
    callback: EventListener | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener<K extends keyof Events & string>(
    type: K,
    callback: EventListener<Events[K]> | null,
    options?: EventListenerOptions | boolean,
  ): void;
  removeEventListener(
    type: string,
    callback: EventListener | null,
    options?: EventListenerOptions | boolean,
  ): void;
  // Accepts the events of this package and of the global Event class.
  dispatchEvent(event: Pick<Event, "type" | "defaultPrevented">): boolean;
}

export interface RTCConfiguration {
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  bundlePolicy?: RTCBundlePolicy;
  rtcpMuxPolicy?: RTCRtcpMuxPolicy;
  iceCandidatePoolSize?: number;
  certificates?: RTCCertificate[];
}

export interface RTCIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RTCConfigurationInput
  extends Omit<RTCConfiguration, "iceServers" | "certificates"> {
  iceServers?: Iterable<RTCIceServerInput>;
  certificates?: Iterable<RTCCertificate>;
}

export interface RTCIceServerInput extends Omit<RTCIceServer, "urls"> {
  urls: string | Iterable<string>;
}

export interface RTCDataChannelInit {
  ordered?: boolean;
  maxPacketLifeTime?: number;
  maxRetransmits?: number;
  protocol?: string;
  negotiated?: boolean;
  id?: number;
}

export interface RTCSessionDescriptionInit {
  type: RTCSdpType;
  sdp?: string;
}

export type RTCLocalSessionDescriptionInit = Partial<RTCSessionDescriptionInit>;

export type RTCSessionDescriptionCallback = (description: RTCSessionDescriptionInit) => void;
export type RTCPeerConnectionErrorCallback = (error: DOMException) => void;

export interface RTCOfferOptions {
  iceRestart?: boolean;
}

export interface RTCIceCandidateInit {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
  relayProtocol?: string | null;
  url?: string | null;
}

export interface RTCIceParameters {
  usernameFragment: string;
  password: string;
}

export class RTCIceCandidatePair {
  private constructor();
  readonly local: RTCIceCandidate;
  readonly remote: RTCIceCandidate;
}

export interface RTCCertificateKeygenAlgorithm {
  name: string;
  expires?: number;
  hash?: string | { name: string };
  modulusLength?: number;
  publicExponent?: Uint8Array;
  namedCurve?: string;
}

export class RTCSessionDescription {
  constructor(init: RTCSessionDescriptionInit);
  type: RTCSdpType;
  sdp: string;
  toJSON(): RTCSessionDescriptionInit;
}

export class RTCIceCandidate {
  constructor(init?: RTCIceCandidateInit);
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
  readonly usernameFragment: string | null;
  readonly foundation: string | null;
  readonly component: RTCIceComponent | null;
  readonly priority: number | null;
  readonly address: string | null;
  readonly protocol: RTCIceProtocol | null;
  readonly port: number | null;
  readonly type: RTCIceCandidateType | null;
  readonly tcpType: RTCIceTcpCandidateType | null;
  readonly relatedAddress: string | null;
  readonly relatedPort: number | null;
  readonly relayProtocol: string | null;
  readonly url: string | null;
  toJSON(): RTCIceCandidateInit;
}

export interface RTCDtlsFingerprint {
  algorithm: string;
  value: string;
}

export class RTCCertificate {
  private constructor();
  readonly expires: number;
  getFingerprints(): RTCDtlsFingerprint[];
}

export interface RTCDataChannelEventMap {
  bufferedamountlow: Event;
  close: Event;
  closing: Event;
  error: RTCErrorEvent;
  message: MessageEvent;
  open: Event;
}

export class RTCDataChannel extends EventTarget<RTCDataChannelEventMap> {
  private constructor();
  readonly label: string;
  readonly ordered: boolean;
  readonly maxPacketLifeTime: number | null;
  readonly maxRetransmits: number | null;
  readonly protocol: string;
  readonly negotiated: boolean;
  readonly id: number | null;
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: BinaryType;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: Event) => void) | null;
  onerror: ((event: RTCErrorEvent) => void) | null;
  onclosing: ((event: Event) => void) | null;
  onbufferedamountlow: ((event: Event) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  close(): void;
}

export class RTCDataChannelEvent extends Event {
  constructor(type: string, init: EventInit & { channel: RTCDataChannel });
  readonly channel: RTCDataChannel;
}

export class RTCPeerConnectionIceEvent extends Event {
  constructor(
    type: string,
    init?: EventInit & { candidate?: RTCIceCandidate | null; url?: string | null },
  );
  readonly candidate: RTCIceCandidate | null;
  readonly url: string | null;
}

export class RTCPeerConnectionIceErrorEvent extends Event {
  constructor(
    type: string,
    init?: EventInit & {
      address?: string | null;
      port?: number | null;
      url?: string;
      errorCode?: number;
      errorText?: string;
    },
  );
  readonly address: string | null;
  readonly port: number | null;
  readonly url: string;
  readonly errorCode: number;
  readonly errorText: string;
}

export class RTCError extends DOMException {
  constructor(
    init: {
      errorDetail: string;
      sdpLineNumber?: number | null;
      sctpCauseCode?: number | null;
      receivedAlert?: number | null;
      sentAlert?: number | null;
    },
    message?: string,
  );
  readonly code: number;
  readonly errorDetail: string;
  readonly sdpLineNumber: number | null;
  readonly sctpCauseCode: number | null;
  readonly receivedAlert: number | null;
  readonly sentAlert: number | null;
}

export class RTCErrorEvent extends Event {
  constructor(type: string, init?: EventInit & { error?: RTCError });
  readonly error: RTCError | undefined;
}

export interface RTCDtlsTransportEventMap {
  error: Event;
  statechange: Event;
}

export class RTCDtlsTransport extends EventTarget<RTCDtlsTransportEventMap> {
  private constructor();
  readonly state: RTCDtlsTransportState;
  readonly iceTransport: RTCIceTransport;
  onstatechange: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  getRemoteCertificates(): ArrayBuffer[];
}

export interface RTCIceTransportEventMap {
  gatheringstatechange: Event;
  selectedcandidatepairchange: Event;
  statechange: Event;
}

export class RTCIceTransport extends EventTarget<RTCIceTransportEventMap> {
  private constructor();
  readonly role: RTCIceRole;
  readonly component: RTCIceComponent;
  readonly state: RTCIceTransportState;
  readonly gatheringState: RTCIceGathererState;
  onstatechange: ((event: Event) => void) | null;
  ongatheringstatechange: ((event: Event) => void) | null;
  onselectedcandidatepairchange: ((event: Event) => void) | null;
  getLocalCandidates(): RTCIceCandidate[];
  getRemoteCandidates(): RTCIceCandidate[];
  getSelectedCandidatePair(): RTCIceCandidatePair | null;
  getLocalParameters(): RTCIceParameters | null;
  getRemoteParameters(): RTCIceParameters | null;
}

export interface RTCSctpTransportEventMap {
  statechange: Event;
}

export class RTCSctpTransport extends EventTarget<RTCSctpTransportEventMap> {
  private constructor();
  readonly transport: RTCDtlsTransport;
  readonly state: RTCSctpTransportState;
  readonly maxMessageSize: number;
  readonly maxChannels: number | null;
  onstatechange: ((event: Event) => void) | null;
}

export interface RTCStats {
  readonly id: string;
  readonly timestamp: number;
}

export interface RTCPeerConnectionStats extends RTCStats {
  readonly type: "peer-connection";
  readonly dataChannelsOpened: number;
  readonly dataChannelsClosed: number;
}

export interface RTCTransportStats extends RTCStats {
  readonly type: "transport";
  readonly dtlsState: RTCDtlsTransportState;
  readonly iceState: RTCIceTransportState;
  readonly iceRole: RTCIceRole;
  readonly iceLocalUsernameFragment?: string;
  readonly selectedCandidatePairId?: string;
  readonly selectedCandidatePairChanges: number;
  readonly dtlsRole: "client" | "server" | "unknown";
  readonly tlsVersion?: string;
  readonly dtlsCipher?: string;
  readonly localCertificateId?: string;
  readonly remoteCertificateId?: string;
  readonly packetsSent?: number;
  readonly bytesSent?: number;
  readonly packetsReceived?: number;
  readonly bytesReceived?: number;
}

export interface RTCIceCandidatePairStats extends RTCStats {
  readonly type: "candidate-pair";
  readonly transportId: string;
  readonly localCandidateId: string;
  readonly remoteCandidateId: string;
  readonly state: "succeeded" | "failed";
  readonly nominated?: boolean;
}

export interface RTCIceCandidateStats extends RTCStats {
  readonly type: "local-candidate" | "remote-candidate";
  readonly transportId: string;
  readonly address?: string;
  readonly port?: number;
  readonly protocol?: RTCIceProtocol;
  readonly candidateType?: RTCIceCandidateType;
  readonly priority?: number;
  readonly foundation?: string;
  readonly relatedAddress?: string;
  readonly relatedPort?: number;
  readonly usernameFragment?: string;
  readonly tcpType?: RTCIceTcpCandidateType;
}

export interface RTCDataChannelStats extends RTCStats {
  readonly type: "data-channel";
  readonly label: string;
  readonly protocol: string;
  readonly dataChannelIdentifier?: number;
  readonly state: RTCDataChannelState;
  readonly messagesSent: number;
  readonly bytesSent: number;
  readonly messagesReceived: number;
  readonly bytesReceived: number;
}

export interface RTCCertificateStats extends RTCStats {
  readonly type: "certificate";
  readonly fingerprint: string;
  readonly fingerprintAlgorithm: string;
  readonly base64Certificate: string;
}

export type RTCStatsReportEntry =
  | RTCPeerConnectionStats
  | RTCTransportStats
  | RTCIceCandidatePairStats
  | RTCIceCandidateStats
  | RTCDataChannelStats
  | RTCCertificateStats;

export class RTCStatsReport implements ReadonlyMap<string, RTCStatsReportEntry> {
  private constructor();
  readonly size: number;
  get(id: string): RTCStatsReportEntry | undefined;
  has(id: string): boolean;
  keys(): IterableIterator<string>;
  values(): IterableIterator<RTCStatsReportEntry>;
  entries(): IterableIterator<[string, RTCStatsReportEntry]>;
  [Symbol.iterator](): IterableIterator<[string, RTCStatsReportEntry]>;
  forEach(
    callback: (
      stats: RTCStatsReportEntry,
      id: string,
      report: ReadonlyMap<string, RTCStatsReportEntry>,
    ) => void,
    thisArg?: unknown,
  ): void;
}

export interface RTCPeerConnectionEventMap {
  connectionstatechange: Event;
  datachannel: RTCDataChannelEvent;
  icecandidate: RTCPeerConnectionIceEvent;
  icecandidateerror: RTCPeerConnectionIceErrorEvent;
  iceconnectionstatechange: Event;
  icegatheringstatechange: Event;
  negotiationneeded: Event;
  signalingstatechange: Event;
}

export class RTCPeerConnection extends EventTarget<RTCPeerConnectionEventMap> {
  static generateCertificate(algorithm: RTCCertificateKeygenAlgorithm): Promise<RTCCertificate>;
  constructor(configuration?: RTCConfigurationInput);
  readonly localDescription: RTCSessionDescription | null;
  readonly currentLocalDescription: RTCSessionDescription | null;
  readonly pendingLocalDescription: RTCSessionDescription | null;
  readonly remoteDescription: RTCSessionDescription | null;
  readonly currentRemoteDescription: RTCSessionDescription | null;
  readonly pendingRemoteDescription: RTCSessionDescription | null;
  readonly signalingState: RTCSignalingState;
  readonly iceGatheringState: RTCIceGatheringState;
  readonly iceConnectionState: RTCIceConnectionState;
  readonly connectionState: RTCPeerConnectionState;
  readonly canTrickleIceCandidates: boolean | null;
  readonly sctp: RTCSctpTransport | null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null;
  onicecandidateerror: ((event: RTCPeerConnectionIceErrorEvent) => void) | null;
  onicegatheringstatechange: ((event: Event) => void) | null;
  oniceconnectionstatechange: ((event: Event) => void) | null;
  onconnectionstatechange: ((event: Event) => void) | null;
  onsignalingstatechange: ((event: Event) => void) | null;
  onnegotiationneeded: ((event: Event) => void) | null;
  createDataChannel(label: string, init?: RTCDataChannelInit | null): RTCDataChannel;
  /** @deprecated Use the promise form. */
  createOffer(
    successCallback: RTCSessionDescriptionCallback,
    failureCallback: RTCPeerConnectionErrorCallback,
    options?: RTCOfferOptions,
  ): Promise<void>;
  createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit>;
  /** @deprecated Use the promise form. */
  createAnswer(
    successCallback: RTCSessionDescriptionCallback,
    failureCallback: RTCPeerConnectionErrorCallback,
  ): Promise<void>;
  createAnswer(): Promise<RTCSessionDescriptionInit>;
  /** @deprecated Use the promise form. */
  setLocalDescription(
    description: RTCLocalSessionDescriptionInit | null | undefined,
    successCallback: () => void,
    failureCallback: RTCPeerConnectionErrorCallback,
  ): Promise<void>;
  setLocalDescription(description?: RTCLocalSessionDescriptionInit | null): Promise<void>;
  /** @deprecated Use the promise form. */
  setRemoteDescription(
    description: RTCSessionDescriptionInit,
    successCallback: () => void,
    failureCallback: RTCPeerConnectionErrorCallback,
  ): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  /** @deprecated Use the promise form. */
  addIceCandidate(
    candidate: RTCIceCandidateInit | RTCIceCandidate | null | undefined,
    successCallback: () => void,
    failureCallback: RTCPeerConnectionErrorCallback,
  ): Promise<void>;
  addIceCandidate(candidate?: RTCIceCandidateInit | RTCIceCandidate | null): Promise<void>;
  getConfiguration(): RTCConfiguration;
  setConfiguration(configuration?: RTCConfigurationInput): void;
  getStats(selector?: null): Promise<RTCStatsReport>;
  restartIce(): void;
  close(): void;
}

export namespace nonstandard {
  interface IceUdpMuxRequest {
    ufrag: string;
    localUfrag: string;
    host: string;
    port: number;
  }

  interface IceUdpMuxListener {
    port(): number;
    address(): string | undefined;
    onUnhandledStunRequest(callback: (request: IceUdpMuxRequest) => void): void;
    close(): void;
    stop(): void;
  }

  interface PeerConnectionConfiguration {
    enableIceUdpMux?: boolean;
    /** Port of the listener to use with `enableIceUdpMux`. Defaults to the oldest open listener. */
    iceUdpMuxPort?: number;
    /** Numeric local IP for a dedicated ICE socket. For UDP mux, bind the listener instead. */
    bindAddress?: string;
    /** Inclusive UDP port range. Mutually exclusive with iceUdpMuxPort. */
    portRange?: { min: number; max: number };
    disableFingerprintVerification?: boolean;
    maxMessageSize?: number;
  }

  interface LocalIceCredentials {
    iceUfrag: string;
    icePwd: string;
  }

  interface CertificateFingerprint {
    algorithm: string;
    value: string;
  }

  interface ImportedCertificate {
    certificatePem: string;
    privateKeyPem: string;
    expires?: number;
  }

  const IceUdpMuxListener: {
    new (port: number, address?: string): IceUdpMuxListener;
  };
  const configurePeerConnection: (
    peerConnection: RTCPeerConnection,
    configuration: PeerConnectionConfiguration,
  ) => void;
  const setLocalIceCredentials: (
    peerConnection: RTCPeerConnection,
    credentials: LocalIceCredentials,
  ) => void;
  const getRemoteFingerprint: (peerConnection: RTCPeerConnection) => CertificateFingerprint | null;
  const importCertificate: (material: ImportedCertificate) => RTCCertificate;
}
