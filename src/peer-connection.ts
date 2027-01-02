import type { RTCCertificate } from "./certificate";
import {
  createDefaultNativeCertificate,
  generateCertificate,
  getCertificateMaterial,
  sameCertificateSet,
} from "./certificate";
import { exceedsStreamLimit, failChannelCreation, rejectChannel } from "./channel/lifecycle";
import { MessageScheduler } from "./channel/message-scheduler";
import { ReceiveWindow } from "./channel/receive-window";
import {
  assignDataChannelIdsFromDtlsRole,
  flushPendingNativeDataChannelEvents,
  isDataChannelIdInUse,
  pendingChannelEvents,
  registerDataChannelId,
  unregisterDataChannelId,
} from "./channel/registry";
import {
  pairDataChannelById,
  pairExistingDataChannels,
  pairWithRemoteDescription,
  registerAppliedLocalDescription,
  registerLocalDescriptionForPairing,
  unregisterLocalDescriptionsForPairing,
} from "./compatibility/local-peers";
import type { NormalizedConfiguration } from "./configuration";
import {
  cloneConfiguration,
  normalizePeerConnectionConfiguration,
  supportedIceServers,
  unsupportedIceServerReason,
} from "./configuration";
import {
  DATA_CHANNEL_ANNOUNCEMENT_WAIT_INTERVAL_MS,
  DATA_CHANNEL_ANNOUNCEMENT_WAIT_TIMEOUT_MS,
  DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS,
  DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS,
  DEFAULT_SCTP_MAX_MESSAGE_SIZE,
  INITIAL_SCTP_MAX_MESSAGE_SIZE,
  LIBDATACHANNEL_SCTP_MAX_CHANNELS,
  MAX_REMOTE_ICE_CANDIDATES,
  OPEN_MESSAGE_HEADER_BYTES,
} from "./constants";
import type { ChannelEvent, NormalizedDataChannelInit } from "./data-channel";
import {
  normalizeDataChannelInit,
  RTCDataChannel,
  UnsupportedNativeDataChannel,
} from "./data-channel";
import { kInternalConstruct, makeDOMException, mapNativeError } from "./errors";
import type { RTCDataChannelEvent as DataChannelEventType } from "./events";
import {
  defineEventHandlers,
  makeEvent,
  RTCDataChannelEvent,
  RTCPeerConnectionIceErrorEvent,
  RTCPeerConnectionIceEvent,
  SimpleEventTarget,
} from "./events";
import type {
  NativeDataChannel,
  NativeDataChannelEvent,
  NativeEvent,
  NativeEventCallback,
  NativePeerConnection,
  NativePeerConnectionConfiguration,
  NativePeerEvent,
  RTCIceConnectionState,
  RTCIceGatheringState,
  RTCPeerConnectionState,
  RTCSignalingState,
} from "./native/binding";
import { native } from "./native/binding";
import type { NonstandardPeerConfiguration } from "./nonstandard";
import type {
  IceCredentials,
  NormalizedCandidateInit,
  SdpDescriptionLike,
  RTCSessionDescription as SessionDescriptionType,
} from "./sdp";
import {
  alignMediaSections,
  appendRemoteCandidateToDescription,
  assertValidDescriptionCandidates,
  assertValidSdpSyntax,
  createIceRestartCredentials,
  dataOnlyDescription,
  dataSectionMid,
  dataTransportSection,
  extractIceCandidatesFromDescription,
  firstIceParameters,
  hasDataMediaSection,
  hasDifferentIceCredentials,
  hasTrickleIceOption,
  isAnswer,
  isDataTransportCandidate,
  limitIceCandidateLinesInDescription,
  markJsOnlyIceRestart,
  maxMessageSizeFromSdp,
  normalizeAddIceCandidateInput,
  normalizeDescription,
  normalizeLocalDescriptionInit,
  parseSdpMediaSections,
  publicDescription,
  RTCIceCandidate,
  RTCSessionDescription,
  rejectsDataMediaSection,
  rewriteIceCredentials,
  stripIceCandidateLinesFromDescription,
} from "./sdp";
import {
  commitLocalDescription,
  commitRemoteDescription,
  descriptionSignalingState,
  implicitLocalDescriptionType,
  implicitRollbackLocalDescription,
  refreshCurrentOrPendingLocalDescription,
  restoreLocalTransportAfterRollback,
  rollbackCandidateGathering,
  rollbackLocalDescription,
  rollbackRemoteDescription,
  setPendingLocalDescription,
  setPendingRemoteDescription,
  syncSignalingStateFromDescriptions,
} from "./signaling/descriptions";
import {
  addIceCandidate,
  addRenegotiatedRemoteCandidates,
  flushPendingRemoteCandidatesForNative,
  queuePendingRemoteCandidatesForNative,
  rememberLocalIceCandidate,
  rememberRemoteIceCandidate,
} from "./signaling/ice-candidates";
import { withLegacyCallbacks } from "./signaling/legacy-callbacks";
import { afterOperationsIdle, chainOperation, closeOperations } from "./signaling/operations";
import { assertValidRemoteDescription } from "./signaling/validate-remote";
import type { RTCStatsReport } from "./stats";
import { collectStats } from "./stats";
import type { EventLoopHold } from "./timing";
import { holdEventLoop, nextTask } from "./timing";
import { RTCSctpTransport } from "./transports";
import { byteLength, toUSVString, validateByteLength } from "./webidl";

type EventHandler = ((event: unknown) => unknown) | null;

// A description from JavaScript, which may carry internal pairing markers.
type DescriptionInput = SdpDescriptionLike;

// Native ICE and gathering events held until the facade can dispatch them.
export type DeferredIceEvent =
  | NativePeerEvent
  | {
      target?: undefined;
      type: "icegatheringstatechange";
      state: RTCIceGatheringState;
      endDispatched?: boolean;
    };

// Unlike a transport failure, this event belongs to the gathering generation
// and must be discarded if its offer is rolled back.
const gatheringFailure = {
  target: "peerconnection",
  type: "iceconnectionstatechange",
  state: "failed",
} as const;

const peerEvents = [
  "connectionstatechange",
  "datachannel",
  "icecandidate",
  "icecandidateerror",
  "iceconnectionstatechange",
  "icegatheringstatechange",
  "negotiationneeded",
  "signalingstatechange",
];

// The native dispatcher roots this callback until shutdown. Keep its closure
// separate from the peer constructor and retain only targets with live work.
class PeerEvents {
  private readonly targets = new Set<SimpleEventTarget>();

  constructor(private readonly owner: WeakRef<RTCPeerConnection>) {}

  retain(target: SimpleEventTarget, needed: boolean) {
    if (needed) this.targets.add(target);
    else this.targets.delete(target);
  }

  clear() {
    this.targets.clear();
  }

  dispatch = this.createDispatch();

  // Native can still report events after it was replaced.
  disconnect() {
    this.dispatch = this.createDispatch();
  }

  private createDispatch(): NativeEventCallback {
    const dispatch: NativeEventCallback = (event, payloads) => {
      const peer = this.owner.deref();
      if (!peer || dispatch !== this.dispatch) return;
      if (payloads !== undefined) peer._handleNativeMessages(event as Uint32Array, payloads);
      else if (Array.isArray(event)) peer._handleNativeEventBatch(event);
      else peer._handleNativeEvent(event as NativeEvent);
    };
    return dispatch;
  }
}

export class RTCPeerConnection extends SimpleEventTarget {
  readonly _nativeEvents = new PeerEvents(new WeakRef(this));
  // Declared for the typed modules; the class body is typed in a later step.
  _native: NativePeerConnection | null;
  _nonstandardConfiguration: NonstandardPeerConfiguration;
  _iceRole: "controlled" | "controlling" | "unknown";
  _closed: boolean;
  _localIceCandidates: RTCIceCandidate[];
  // Normalized addIceCandidate() input, or candidates exchanged in this process.
  _remoteIceCandidates: NormalizedCandidateInit[];
  _pairedPeer: RTCPeerConnection | null;
  _remoteTransportClosed: boolean;
  // State changes from a remote close, held until its channels have closed.
  _remoteCloseEvents: NativePeerEvent[] = [];
  _sctpTransport: RTCSctpTransport | null;
  _nativeCertificates: RTCCertificate[] | null;
  _channels: Map<number, RTCDataChannel>;
  readonly _messageScheduler = new MessageScheduler();
  readonly _receiveWindow = new ReceiveWindow(
    () => this._native,
    (isEnough) => this._dropUnclaimedDataChannels(isEnough),
    () => {
      for (const channel of this._channels.values()) channel._scheduleMessageEventFlush();
    },
  );
  _operationsPending: number;
  _dataChannelIdRefreshNeeded: boolean;
  _configuration: NormalizedConfiguration;
  _connectionState: RTCPeerConnectionState;
  _iceConnectionState: RTCIceConnectionState;
  #pendingIceCompletion: { localUfrag: string; remoteUfrag: string } | null = null;
  _iceGatheringState: RTCIceGatheringState;
  _signalingState: RTCSignalingState;
  _lastDispatchedConnectionState: RTCPeerConnectionState;
  _lastDispatchedIceConnectionState: RTCIceConnectionState;
  _lastDispatchedIceGatheringState: RTCIceGatheringState;
  _lastDispatchedSignalingState: RTCSignalingState;
  _suppressNextNativeSignalingState: string | null;
  _canTrickleIceCandidates: boolean | null;
  _localDescription: SessionDescriptionType | null;
  _remoteDescription: SessionDescriptionType | null;
  // Native already uses the pending provisional answer.
  _provisionalAnswerApplied: boolean;
  _currentLocalDescription: SessionDescriptionType | null;
  _currentRemoteDescription: SessionDescriptionType | null;
  _pendingLocalDescription: SessionDescriptionType | null;
  _pendingRemoteDescription: SessionDescriptionType | null;
  _lastCreatedOffer: SessionDescriptionType | null;
  _lastCreatedAnswer: SessionDescriptionType | null;
  _localDescriptionPairingKeys: Set<string>;
  _selfRemoteDescription: boolean;
  // Set by the application, until native applies a local description with them.
  _nonstandardLocalIceCredentials: IceCredentials | null;
  _pendingIceRestartCredentials: IceCredentials | null;
  _iceRestartPending: boolean;
  // The remote credentials native ICE uses. A remote restart changes the
  // descriptions but not the native generation.
  _nativeRemoteIceCredentials: IceCredentials | null;
  // The ICE generation in use, kept while native ICE restarts in case the
  // restart is rolled back or the remote peer does not follow it.
  _previousIceGeneration: {
    localCandidates: RTCIceCandidate[];
    gatheringState: RTCIceGatheringState;
    gatheringStateOutdated: boolean;
    remoteCredentials: IceCredentials | null;
    remoteCandidates: NormalizedCandidateInit[];
    remoteCandidatesForwarded: number;
  } | null;
  // Queued candidates of replaced generations precede these native signaling states.
  _staleIceEventsUntil: string[];
  _jsOnlyIceRestartOfferPending: boolean;
  _jsOnlyIceRestartRemoteOffer: boolean;
  _pendingRemoteCandidatesForNative: NormalizedCandidateInit[];
  _remoteCandidatesForwardedToNative: number;
  _deferredIceEvents: DeferredIceEvent[];
  _processingDeferredIceEvent: boolean;
  _iceEventFlushScheduled: boolean;
  _iceEventIdleCallbacks: Array<() => void>;
  _nativeCandidateGatheringScheduled: boolean;
  _candidateGatheringFailed: boolean;
  _iceRestarted: boolean;
  // Until a new ICE generation reports a state, _iceGatheringState is the one of the last.
  _iceGatheringStateOutdated: boolean;
  // The last created offer has the credentials of a discarded ICE generation.
  _lastCreatedOfferRolledBack: boolean;
  // Native gathers once per peer. Its events are replayed for an offer or
  // answer that follows the rollback of the initial offer.
  _operationQueue: Array<() => void>;
  _operationIdleCallbacks: Array<() => void>;
  _negotiationNeeded: boolean;
  _negotiationNeededOnIdle: boolean;
  // restartIce() asks for renegotiation until an offer or answer carries the
  // restart. Rolling back that offer puts the request back.
  _restartIceRequested: boolean;
  _restartIceOffered: boolean;
  _pendingDataChannelEvents: Map<RTCDataChannel, DataChannelEventType>;
  // Closed channels that the receive window counts until a listener is added.
  _closedUnclaimedChannels = new Set<RTCDataChannel>();
  // Closed channels whose listener has not run yet. It can still be removed.
  _closedBeforeListener = new Set<RTCDataChannel>();
  _pendingNativeDataChannelEvents: Map<number, ChannelEvent[]>;
  _usedDataChannelIds: Map<number, RTCDataChannel>;
  _localDataChannelCount: number;
  _dataChannelsOpened = 0;
  _dataChannelsClosed = 0;
  _dataChannelFlushScheduled: boolean;
  _dataChannelOpenRepairScheduled: boolean;
  _dataChannelOpenRepairDeadline: number;
  _sctpTransportUpdateScheduled: boolean;
  _associationFailed = false;
  _associationEnded = false;
  _sctpConnectedTransitionScheduled: boolean;
  _sctpConnectedTransitionReady: boolean;
  _eventLoopHold: EventLoopHold | null = null;
  _eventLoopHoldReason: "connecting" | "open" | null = null;
  // Backing field for the ondatachannel accessor, which must stay an accessor.
  _ondatachannel: EventHandler;
  declare onconnectionstatechange: EventHandler;
  declare onicecandidate: EventHandler;
  declare onicecandidateerror: EventHandler;
  declare oniceconnectionstatechange: EventHandler;
  declare onicegatheringstatechange: EventHandler;
  declare onnegotiationneeded: EventHandler;
  declare onsignalingstatechange: EventHandler;

  static generateCertificate(algorithm: unknown) {
    return generateCertificate(algorithm);
  }

  constructor(configuration = {}) {
    super();
    const normalizedConfiguration = normalizePeerConnectionConfiguration(configuration);
    this._configuration = normalizedConfiguration;
    this._channels = new Map();
    this._usedDataChannelIds = new Map();
    this._dataChannelIdRefreshNeeded = false;
    this._closed = false;
    this._localDescription = null;
    this._remoteDescription = null;
    this._provisionalAnswerApplied = false;
    this._currentLocalDescription = null;
    this._pendingLocalDescription = null;
    this._currentRemoteDescription = null;
    this._pendingRemoteDescription = null;
    this._localDescriptionPairingKeys = new Set();
    this._pairedPeer = null;
    this._sctpTransport = null;
    this._canTrickleIceCandidates = null;
    this._selfRemoteDescription = false;
    this._localIceCandidates = [];
    this._remoteIceCandidates = [];
    this._pendingRemoteCandidatesForNative = [];
    this._remoteCandidatesForwardedToNative = 0;
    this._deferredIceEvents = [];
    this._iceEventFlushScheduled = false;
    this._processingDeferredIceEvent = false;
    this._iceEventIdleCallbacks = [];
    this._iceRole = "unknown";
    this._nonstandardLocalIceCredentials = null;
    this._nonstandardConfiguration = {
      enableIceUdpMux: false,
      disableFingerprintVerification: false,
      maxMessageSize: undefined,
    };
    this._lastCreatedOffer = null;
    this._lastCreatedAnswer = null;
    this._nativeCandidateGatheringScheduled = false;
    this._candidateGatheringFailed = false;
    this._iceRestarted = false;
    this._iceGatheringStateOutdated = false;
    this._lastCreatedOfferRolledBack = false;
    this._iceRestartPending = false;
    this._nativeRemoteIceCredentials = null;
    this._previousIceGeneration = null;
    this._staleIceEventsUntil = [];
    this._pendingIceRestartCredentials = null;
    this._jsOnlyIceRestartOfferPending = false;
    this._jsOnlyIceRestartRemoteOffer = false;
    this._operationsPending = 0;
    this._operationQueue = [];
    this._operationIdleCallbacks = [];
    this._suppressNextNativeSignalingState = null;
    this._sctpTransportUpdateScheduled = false;
    this._sctpConnectedTransitionScheduled = false;
    this._sctpConnectedTransitionReady = false;
    this._dataChannelOpenRepairScheduled = false;
    this._dataChannelOpenRepairDeadline = 0;
    this._localDataChannelCount = 0;
    this._negotiationNeeded = false;
    this._negotiationNeededOnIdle = false;
    this._restartIceRequested = false;
    this._restartIceOffered = false;
    this._ondatachannel = null;
    this._pendingDataChannelEvents = new Map();
    this._pendingNativeDataChannelEvents = new Map();
    this._dataChannelFlushScheduled = false;
    this._connectionState = "new";
    this._iceConnectionState = "new";
    this._lastDispatchedConnectionState = "new";
    this._lastDispatchedIceConnectionState = "new";
    this._lastDispatchedIceGatheringState = "new";
    this._remoteTransportClosed = false;
    this._iceGatheringState = "new";
    this._signalingState = "stable";
    this._lastDispatchedSignalingState = "stable";
    this._native = null;
    this._nativeCertificates = null;
    this._watchEventHandlers(() => {
      this._nativeEvents.retain(
        this,
        !this._closed &&
          (this._operationsPending > 0 || peerEvents.some((type) => this._hasEventConsumer(type))),
      );
    });
  }

  getConfiguration() {
    return cloneConfiguration(this._configuration);
  }

  // Without media there is no track to select, so only null is valid.
  async getStats(selector: unknown = null): Promise<RTCStatsReport> {
    if (selector !== null) throw new TypeError("getStats() selector must be null");
    return collectStats(this);
  }

  _ensureNativePeerConnection() {
    this._assertNotClosed();
    if (this._native) return this._native;
    const nativeConfiguration: NativePeerConnectionConfiguration = {
      iceServers: supportedIceServers(this._configuration.iceServers),
      iceTransportPolicy: this._configuration.iceTransportPolicy,
      ...this._nonstandardConfiguration,
    };
    let nativeCertificates = this._nativeCertificates ?? this._configuration.certificates;
    if (nativeCertificates.length === 0) {
      nativeCertificates = [createDefaultNativeCertificate()];
    }
    const material = getCertificateMaterial(nativeCertificates[0]);
    if (material) {
      nativeConfiguration.certificatePem = material.certificatePem;
      nativeConfiguration.keyPem = material.keyPem;
    }
    const nativePeerConnection = new native.NativePeerConnection(
      nativeConfiguration,
      this._nativeEvents.dispatch,
    );
    this._nativeCertificates = nativeCertificates;
    this._native = nativePeerConnection;
    return this._native;
  }

  setConfiguration(configuration = {}) {
    this._assertNotClosed();
    const normalizedConfiguration = normalizePeerConnectionConfiguration(
      configuration,
      this._configuration,
    );
    this._assertNotClosed();
    if (normalizedConfiguration.bundlePolicy !== this._configuration.bundlePolicy) {
      throw makeDOMException("bundlePolicy cannot be changed", "InvalidModificationError");
    }
    if (normalizedConfiguration.rtcpMuxPolicy !== this._configuration.rtcpMuxPolicy) {
      throw makeDOMException("rtcpMuxPolicy cannot be changed", "InvalidModificationError");
    }
    if (
      !sameCertificateSet(normalizedConfiguration.certificates, this._configuration.certificates)
    ) {
      throw makeDOMException("certificates cannot be changed", "InvalidModificationError");
    }
    if (
      this._localDescription &&
      normalizedConfiguration.iceCandidatePoolSize !== this._configuration.iceCandidatePoolSize
    ) {
      throw makeDOMException(
        "iceCandidatePoolSize cannot change with an applied local description",
        "InvalidModificationError",
      );
    }
    // A channel or an offer may have created the native agent before gathering.
    // An active generation keeps its configuration until the next ICE restart.
    if (this._native && this._native.iceGatheringState === "new") {
      try {
        this._native.setIceConfiguration({
          iceServers: supportedIceServers(normalizedConfiguration.iceServers),
          iceTransportPolicy: normalizedConfiguration.iceTransportPolicy,
        });
      } catch (error) {
        throw mapNativeError(error, "OperationError");
      }
    }
    this._configuration = normalizedConfiguration;
  }

  get localDescription() {
    return publicDescription(this._pendingLocalDescription || this._currentLocalDescription);
  }

  get currentLocalDescription() {
    return publicDescription(this._currentLocalDescription);
  }

  get pendingLocalDescription() {
    return publicDescription(this._pendingLocalDescription);
  }

  get remoteDescription() {
    return publicDescription(this._pendingRemoteDescription || this._currentRemoteDescription);
  }

  get currentRemoteDescription() {
    return publicDescription(this._currentRemoteDescription);
  }

  get pendingRemoteDescription() {
    return publicDescription(this._pendingRemoteDescription);
  }

  get signalingState() {
    return this._closed ? "closed" : this._signalingState;
  }

  get iceGatheringState() {
    return this._iceGatheringState;
  }

  get iceConnectionState() {
    return this._iceConnectionState;
  }

  get connectionState() {
    return this._connectionState;
  }

  get canTrickleIceCandidates() {
    return this._canTrickleIceCandidates;
  }

  get sctp() {
    return this._sctpTransport;
  }

  get ondatachannel(): EventHandler {
    return this._ondatachannel;
  }

  set ondatachannel(callback: unknown) {
    const handler =
      typeof callback === "function" ? (callback as (event: unknown) => unknown) : null;
    this._orderEventHandler("ondatachannel", this._ondatachannel, handler);
    this._ondatachannel = handler;
    this._refreshEventInterest?.();
    this._scheduleDataChannelFlush();
  }

  createDataChannel(label: unknown, init: unknown = {}) {
    if (arguments.length === 0) throw new TypeError("createDataChannel requires a label");
    const stringLabel = toUSVString(label);
    const options = normalizeDataChannelInit(init);
    this._assertNotClosed();
    validateByteLength(stringLabel, "label");
    validateByteLength(options.protocol, "protocol");
    if (options.maxPacketLifeTime !== undefined && options.maxRetransmits !== undefined) {
      throw new TypeError("maxPacketLifeTime and maxRetransmits are mutually exclusive");
    }
    if (options.negotiated && options.id === undefined) {
      throw new TypeError("negotiated RTCDataChannel requires an id");
    }
    if (options.id === 65535) throw new TypeError("id must be an integer between 0 and 65534");
    const maxChannels = this._sctpTransport?.maxChannels;
    if (options.id !== undefined && maxChannels != null && options.id >= maxChannels) {
      throw makeDOMException(
        "RTCDataChannel id exceeds the negotiated stream limit",
        "OperationError",
      );
    }
    if (options.id !== undefined && isDataChannelIdInUse(this, options.id)) {
      throw makeDOMException("RTCDataChannel id is already in use", "OperationError");
    }
    if (!options.negotiated && this._openMessageTooLarge(stringLabel, options.protocol)) {
      throw makeDOMException("The label and protocol exceed maxMessageSize", "OperationError");
    }
    const nativeChannel = this._createNativeDataChannel(stringLabel, options);
    // A connected SCTP transport can open the native stream before this call returns.
    const channel = RTCDataChannel._fromNative(
      this,
      nativeChannel,
      "connecting",
      options.id ?? null,
    );
    channel._createdLocally = true;
    this._localDataChannelCount += 1;
    if (this._localDataChannelCount === 1) this._updateNegotiationNeeded();
    assignDataChannelIdsFromDtlsRole(this);
    this._scheduleDataChannelOpenRepair();
    return channel;
  }

  // The message that opens the channel holds the label and the protocol, and it cannot
  // be larger than other messages (RFC 8832, section 5.1).
  _openMessageTooLarge(label: string, protocol: string) {
    const local = this._nonstandardConfiguration?.maxMessageSize ?? Infinity;
    const remote = this._isDataNegotiated() ? this._sctpTransport?.maxMessageSize : undefined;
    const limit = Math.min(local, remote ?? Infinity);
    return (
      limit !== Infinity &&
      OPEN_MESSAGE_HEADER_BYTES + byteLength(label) + byteLength(protocol) > limit
    );
  }

  _createNativeDataChannel(label: string, options: NormalizedDataChannelInit) {
    try {
      return this._ensureNativePeerConnection().createDataChannel(label, options);
    } catch (error) {
      if (
        options.id !== undefined &&
        options.id >= LIBDATACHANNEL_SCTP_MAX_CHANNELS &&
        /stream id is too high/i.test((error as Error | undefined)?.message || "")
      ) {
        return new UnsupportedNativeDataChannel(label, { ...options, id: options.id });
      }
      throw mapNativeError(error);
    }
  }

  createOffer(onSuccess: unknown, onFailure: unknown, options?: unknown): Promise<void>;
  createOffer(options?: unknown): Promise<SessionDescriptionType>;
  async createOffer(...args: unknown[]): Promise<unknown> {
    const callbacks = args.length < 2 ? [] : args.slice(0, 2);
    const options = args[callbacks.length];
    const optionsObject: { iceRestart?: unknown } =
      options !== null && typeof options === "object" ? options : {};
    const iceRestartRequested = optionsObject.iceRestart === true;
    return withLegacyCallbacks(callbacks, async () => {
      this._assertNotClosed();
      return this._chainOperation(() => this._createOffer(iceRestartRequested));
    });
  }

  async _createOffer(iceRestartRequested: boolean) {
    if (this._signalingState !== "stable" && this._signalingState !== "have-local-offer") {
      throw makeDOMException("Cannot create offer in current signaling state", "InvalidStateError");
    }
    try {
      await nextTask();
      if (this._closed) return new Promise<never>(() => {});
      if (iceRestartRequested && !this._nonstandardLocalIceCredentials) {
        this._iceRestartPending = true;
      }
      this._discardIceRestartBeforeConnection();
      let offer = this._createNativeOffer().toJSON();
      const nativeIceRestart = this._iceRestartPending && this._supportsNativeIceRestart();
      const jsOnlyIceRestart =
        this._iceRestartPending && !nativeIceRestart && !this._canApplyNativeIceCredentials();
      if (this._iceRestartPending && !jsOnlyIceRestart) {
        // Gathered candidates belong to the generation that the restart replaces.
        const { sdp } = nativeIceRestart
          ? stripIceCandidateLinesFromDescription(new RTCSessionDescription(offer))
          : offer;
        offer = {
          type: offer.type,
          sdp: rewriteIceCredentials(sdp, this._ensureIceRestartCredentials()),
        };
      }
      this._lastCreatedOffer = new RTCSessionDescription(offer);
      this._lastCreatedOfferRolledBack = false;
      if (jsOnlyIceRestart) markJsOnlyIceRestart(this._lastCreatedOffer);
      return offer;
    } catch (error) {
      throw mapNativeError(error, "InvalidStateError");
    }
  }

  restartIce() {
    if (this._closed) return;
    // Without a local description there are no ICE credentials to replace.
    if (!this._localDescription) return;
    this._iceRestartPending = true;
    this._restartIceRequested = true;
    this._pendingIceRestartCredentials = null;
    this._updateNegotiationNeeded();
  }

  createAnswer(onSuccess: unknown, onFailure: unknown): Promise<void>;
  createAnswer(): Promise<SessionDescriptionType>;
  async createAnswer(...callbacks: unknown[]): Promise<unknown> {
    return withLegacyCallbacks(callbacks, async () => {
      this._assertNotClosed();
      return this._chainOperation(() => this._createAnswer());
    });
  }

  async _createAnswer() {
    if (
      this._signalingState !== "have-remote-offer" &&
      this._signalingState !== "have-local-pranswer"
    ) {
      throw makeDOMException(
        "Cannot create answer in current signaling state",
        "InvalidStateError",
      );
    }
    try {
      await nextTask();
      if (this._closed) return new Promise<never>(() => {});
      if (this._provisionalAnswerApplied && this._pendingLocalDescription) {
        const { sdp } = this._pendingLocalDescription;
        this._lastCreatedAnswer = new RTCSessionDescription({ type: "answer", sdp });
        return this._lastCreatedAnswer.toJSON();
      }
      if (this._jsOnlyIceRestartRemoteOffer) {
        const answer = markJsOnlyIceRestart(this._createNativeAnswer());
        this._lastCreatedAnswer = answer;
        return answer;
      }
      if (!hasDataMediaSection(this._remoteDescription)) {
        this._lastCreatedAnswer = this._createAnswerWithoutData();
        return this._lastCreatedAnswer.toJSON();
      }
      // Native does not know an offer that keeps the ICE generation. It can have gone back to
      // older credentials when a restart was rolled back before the last one connected.
      const answer = (
        this._currentLocalDescription && this._shouldApplyDataOnlyLocalAnswer(null)
          ? this._alignLocalDescription(this._currentLocalDescription)
          : this._createNativeAnswer()
      ).toJSON();
      this._lastCreatedAnswer = new RTCSessionDescription(answer);
      return answer;
    } catch (error) {
      throw mapNativeError(error, "InvalidStateError");
    }
  }

  async setLocalDescription(description: unknown = undefined, ...callbacks: unknown[]) {
    const init = normalizeLocalDescriptionInit(description);
    const marked = description as DescriptionInput | null | undefined;
    const jsOnlyIceRestartDescription = Boolean(marked?._webrtcNodeJsOnlyIceRestart);
    return withLegacyCallbacks(callbacks, async () => {
      this._assertNotClosed();
      return this._chainOperation(async () => {
        await this._setLocalDescription(init, jsOnlyIceRestartDescription);
        this._recheckNegotiationNeededWhenStable();
      });
    });
  }

  async _setLocalDescription(
    init: ReturnType<typeof normalizeLocalDescriptionInit>,
    jsOnlyIceRestartDescription: boolean,
  ) {
    const type = init.type ?? implicitLocalDescriptionType(this);
    let normalized =
      init.type !== undefined || init.sdp !== ""
        ? new RTCSessionDescription({ type, sdp: init.sdp })
        : null;
    if (normalized?.type === "rollback" && this._signalingState !== "have-local-offer") {
      throw makeDOMException(
        "Cannot roll back a local description in current signaling state",
        "InvalidStateError",
      );
    }
    try {
      await nextTask();
      if (this._closed) return new Promise<never>(() => {});
      if (type === "offer") {
        if (this._signalingState !== "stable" && this._signalingState !== "have-local-offer") {
          throw makeDOMException(
            "Cannot set a local offer in current signaling state",
            "InvalidStateError",
          );
        }
      }
      if (normalized?.type === "offer") {
        if (normalized.sdp === "") {
          normalized = null;
        } else if (normalized.sdp !== this._lastCreatedOffer?.sdp) {
          throw makeDOMException(
            "Local offer does not match the last created offer",
            "InvalidModificationError",
          );
        }
      }
      if (normalized?.type === "rollback") {
        if (this._signalingState !== "have-local-offer") {
          throw makeDOMException(
            "Cannot roll back a local description in current signaling state",
            "InvalidStateError",
          );
        }
        const previousState = this._signalingState;
        const rollingBackInitialOffer = !this._isDataNegotiated();
        const nativeBackedRollback =
          !this._jsOnlyIceRestartOfferPending &&
          (hasDataMediaSection(this._localDescription) ||
            this._native?.signalingState === "have-local-offer");
        if (nativeBackedRollback) {
          this._suppressNextNativeSignalingState = "stable";
          try {
            this._ensureNativePeerConnection().setLocalDescription("rollback");
          } catch (error) {
            this._suppressNextNativeSignalingState = null;
            throw error;
          }
        }
        rollbackLocalDescription(this);
        this._restoreIceGeneration();
        restoreLocalTransportAfterRollback(this);
        this._syncStatesFromNative();
        this._signalingState = "stable";
        if (rollingBackInitialOffer) rollbackCandidateGathering(this, nativeBackedRollback);
        this._refreshIceRole();
        this._updateSctpTransport();
        this._dispatchIceGatheringStateChange();
        // Rollback starts outside "stable", so this always holds; the guard is kept.
        if ((previousState as RTCSignalingState) !== this._signalingState) {
          this._dispatchSignalingStateChange();
        }
        await nextTask();
        if (this._suppressNextNativeSignalingState === "stable")
          this._suppressNextNativeSignalingState = null;
        return;
      }
      if (normalized?.type === "pranswer") {
        if (
          this._signalingState !== "have-remote-offer" &&
          this._signalingState !== "have-local-pranswer"
        ) {
          throw makeDOMException(
            "Cannot set a local pranswer in current signaling state",
            "InvalidStateError",
          );
        }
        const previousState = this._signalingState;
        if (normalized.sdp === "") {
          const answer = this._lastCreatedAnswer || (await this._createAnswer());
          normalized = new RTCSessionDescription({ type: "pranswer", sdp: answer.sdp });
        } else if (normalized.sdp !== this._lastCreatedAnswer?.sdp) {
          throw makeDOMException(
            "Local pranswer does not match the last created answer",
            "InvalidModificationError",
          );
        }
        if (this._startsTransport(normalized)) {
          this._applyProvisionalLocalAnswer(normalized);
        } else if (!this._provisionalAnswerApplied) {
          setPendingLocalDescription(this, normalized);
          registerLocalDescriptionForPairing(this);
        }
        this._signalingState = "have-local-pranswer";
        this._refreshIceRole();
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (normalized?.type === "answer") {
        if (
          this._signalingState !== "have-remote-offer" &&
          this._signalingState !== "have-local-pranswer"
        ) {
          throw makeDOMException(
            "Cannot set a local answer in current signaling state",
            "InvalidStateError",
          );
        }
        if (normalized.sdp === "") {
          normalized = null;
        } else if (normalized.sdp !== this._lastCreatedAnswer?.sdp) {
          throw makeDOMException(
            "Local answer does not match the last created answer",
            "InvalidModificationError",
          );
        }
      }
      if (type === "answer" && this._provisionalAnswerApplied) {
        await this._confirmProvisionalLocalAnswer(normalized);
        return;
      }
      if (normalized && !hasDataMediaSection(normalized)) {
        await this._applyNoMediaLocalDescription(normalized);
        return;
      }
      if (!normalized && type === "offer") {
        const cached = this._lastCreatedOffer;
        const needsData =
          this._localDataChannelCount > 0 || hasDataMediaSection(this._localDescription);
        const offer =
          cached && (!needsData || hasDataMediaSection(cached))
            ? cached
            : this._createNativeOffer();
        if (!hasDataMediaSection(offer)) {
          await this._applyNoMediaLocalDescription(offer);
          return;
        }
      }
      if (!normalized && type === "answer" && !hasDataMediaSection(this._remoteDescription)) {
        const answer = this._lastCreatedAnswer || this._createAnswerWithoutData();
        await this._applyNoMediaLocalDescription(answer);
        return;
      }
      if (type === "answer" && this._jsOnlyIceRestartRemoteOffer) {
        const answer = normalized || this._lastCreatedAnswer || this._createNativeAnswer();
        await this._applyJsOnlyLocalAnswer(answer);
        return;
      }
      if (type === "offer" && this._shouldApplyDataOnlyLocalOffer(normalized)) {
        const offer = normalized || this._currentLocalDescription || this._lastCreatedOffer;
        await this._applyDataOnlyLocalOffer(offer);
        return;
      }
      if (type === "answer" && this._shouldApplyDataOnlyLocalAnswer(normalized)) {
        const answer =
          normalized ||
          (this._currentLocalDescription &&
            this._alignLocalDescription(this._currentLocalDescription)) ||
          this._lastCreatedAnswer;
        await this._applyDataOnlyLocalAnswer(answer);
        return;
      }
      const previousIceGatheringState = this._iceGatheringState;
      const previousSignalingState = this._signalingState;
      let appliedIceRestart = false;
      if (
        this._localDescription?.type === type &&
        type !== "offer" &&
        !this._pendingRemoteDescription
      ) {
        this._syncStatesFromNative();
      } else {
        this._discardIceRestartBeforeConnection();
        const hadIceRestartRequest =
          (this._iceRestartPending || jsOnlyIceRestartDescription) && type === "offer";
        const nativeIceRestart = this._supportsNativeIceRestart();
        const useJsOnlyIceRestart =
          hadIceRestartRequest && !nativeIceRestart && !this._canApplyNativeIceCredentials();
        if (useJsOnlyIceRestart) {
          // An earlier createOffer() result can lack a data section added since.
          const localDescription = new RTCSessionDescription(
            normalized || this._createNativeOffer(),
          );
          this._localDescription = markJsOnlyIceRestart(localDescription);
          this._jsOnlyIceRestartOfferPending = true;
          this._signalingState = "have-local-offer";
          appliedIceRestart = true;
        } else {
          if (nativeIceRestart) {
            appliedIceRestart = this._setNativeLocalDescription(type, normalized);
          } else {
            const localDescriptionInit =
              this._nonstandardLocalIceCredentials ?? this._localOfferInit(type, normalized);
            this._ensureNativePeerConnection().setLocalDescription(type, localDescriptionInit);
            this._nonstandardLocalIceCredentials = null;
            appliedIceRestart = hadIceRestartRequest;
          }
          const nativeDescription = this._ensureNativePeerConnection().localDescription();
          this._localDescription = nativeDescription
            ? this._alignLocalDescription(new RTCSessionDescription(nativeDescription))
            : null;
          this._syncStatesFromNative();
          this._scheduleNativeCandidateGathering();
        }
      }
      if (type === "offer") {
        setPendingLocalDescription(this, this._localDescription);
        this._syncSignalingStateFromDescriptions();
      } else if (type === "answer") {
        commitRemoteDescription(this);
        commitLocalDescription(this, this._localDescription);
        this._syncSignalingStateFromDescriptions();
        this._flushPendingRemoteCandidatesForNative();
      }
      registerAppliedLocalDescription(this, normalized ?? null);
      this._refreshIceRole();
      // The native callback can arrive after the next signaling operation starts.
      if (
        !this._closed &&
        previousSignalingState !== this._signalingState &&
        this._lastDispatchedSignalingState !== this._signalingState
      ) {
        this._dispatchSignalingStateChange();
      }
      if (appliedIceRestart) {
        if (previousIceGatheringState === "complete" && !this._supportsNativeIceRestart())
          this._queueSyntheticIceRestartGathering();
        this._restartIceOffered = type === "offer" && this._restartIceRequested;
        this._clearIceRestartRequest();
      }
      await nextTask();
      registerLocalDescriptionForPairing(this);
    } catch (error) {
      throw mapNativeError(error, "InvalidStateError");
    }
  }

  async setRemoteDescription(description: unknown, ...callbacks: unknown[]) {
    const jsOnlyIceRestartDescription = Boolean(
      (description as DescriptionInput | undefined)?._webrtcNodeJsOnlyIceRestart,
    );
    const normalized = normalizeDescription(description);
    return withLegacyCallbacks(callbacks, async () => {
      this._assertNotClosed();
      return this._chainOperation(async () => {
        await this._setRemoteDescription(normalized, jsOnlyIceRestartDescription);
        this._recheckNegotiationNeededWhenStable();
      });
    });
  }

  async _setRemoteDescription(
    normalized: SessionDescriptionType,
    jsOnlyIceRestartDescription: boolean,
  ) {
    if (
      normalized.type === "answer" &&
      this._signalingState !== "have-local-offer" &&
      this._signalingState !== "have-remote-pranswer" &&
      !this._jsOnlyIceRestartOfferPending
    ) {
      throw makeDOMException(
        "Cannot set a remote answer in current signaling state",
        "InvalidStateError",
      );
    }
    if (
      normalized.type === "pranswer" &&
      this._signalingState !== "have-local-offer" &&
      this._signalingState !== "have-remote-pranswer"
    ) {
      throw makeDOMException(
        "Cannot set a remote pranswer in current signaling state",
        "InvalidStateError",
      );
    }
    // As in browsers, a provisional answer cannot be rolled back, also not implicitly.
    if (normalized.type === "offer" && /pranswer$/.test(this._signalingState)) {
      throw makeDOMException(
        "Cannot set a remote offer in current signaling state",
        "InvalidStateError",
      );
    }
    if (normalized.type === "rollback" && this._signalingState !== "have-remote-offer") {
      throw makeDOMException(
        "Cannot roll back a remote description in current signaling state",
        "InvalidStateError",
      );
    }
    try {
      await nextTask();
      if (this._closed) return new Promise<never>(() => {});
      if (
        normalized.type === "answer" &&
        this._signalingState !== "have-local-offer" &&
        this._signalingState !== "have-remote-pranswer" &&
        !this._jsOnlyIceRestartOfferPending
      ) {
        throw makeDOMException(
          "Cannot set a remote answer in current signaling state",
          "InvalidStateError",
        );
      }
      if (normalized.type === "offer" && this._signalingState === "have-local-offer") {
        await implicitRollbackLocalDescription(this);
        if (this._closed) return new Promise<never>(() => {});
      }
      assertValidSdpSyntax(normalized);
      if (normalized.type !== "rollback") {
        assertValidRemoteDescription(this, normalized);
        assertValidDescriptionCandidates(normalized);
      }
      if (normalized.type === "rollback") {
        if (this._signalingState !== "have-remote-offer") {
          throw makeDOMException(
            "Cannot roll back a remote description in current signaling state",
            "InvalidStateError",
          );
        }
        const previousState = this._signalingState;
        if (hasDataMediaSection(this._remoteDescription)) this._rollbackNativeOffer();
        rollbackRemoteDescription(this);
        this._discardRemoteOfferCandidates();
        this._canTrickleIceCandidates = this._remoteDescription
          ? hasTrickleIceOption(this._remoteDescription)
          : null;
        this._iceTransport()?._retainRemoteGeneration();
        this._lastCreatedAnswer = null;
        if (this._pairedPeer?._pairedPeer === this) this._pairedPeer._pairedPeer = null;
        this._pairedPeer = null;
        this._selfRemoteDescription = false;
        this._syncStatesFromNative();
        this._signalingState = "stable";
        this._refreshIceRole();
        this._updateSctpTransport();
        // Rollback starts outside "stable", so this always holds; the guard is kept.
        if ((previousState as RTCSignalingState) !== this._signalingState) {
          this._dispatchSignalingStateChange();
        }
        await nextTask();
        if (this._suppressNextNativeSignalingState === "stable")
          this._suppressNextNativeSignalingState = null;
        return;
      }
      if (
        normalized.type === "answer" &&
        !hasDataMediaSection(normalized) &&
        (this._provisionalAnswerApplied || hasDataMediaSection(this._pendingLocalDescription))
      ) {
        commitLocalDescription(this);
        commitRemoteDescription(this, normalized);
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        this._signalingState = "stable";
        this._endDataTransport();
        if (!this._closed) this._dispatchDataTransportEnd();
        await nextTask();
        return;
      }
      if (
        normalized.type !== "offer" &&
        (this._provisionalAnswerApplied ||
          (normalized.type === "pranswer" && !this._startsTransport(normalized)))
      ) {
        const previousState = this._signalingState;
        if (this._provisionalAnswerApplied) addRenegotiatedRemoteCandidates(this, normalized);
        setPendingRemoteDescription(this, normalized);
        pairWithRemoteDescription(this, this._remoteDescription);
        if (normalized.type === "answer") {
          commitLocalDescription(this);
          commitRemoteDescription(this);
          this._provisionalAnswerApplied = false;
        }
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        this._syncSignalingStateFromDescriptions();
        this._refreshIceRole();
        assignDataChannelIdsFromDtlsRole(this);
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (
        normalized.type === "offer" &&
        this._isJsOnlyIceRestartRemoteOffer(normalized, jsOnlyIceRestartDescription)
      ) {
        const previousState = this._signalingState;
        addRenegotiatedRemoteCandidates(this, normalized);
        setPendingRemoteDescription(this, markJsOnlyIceRestart(normalized));
        pairWithRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        this._signalingState = "have-remote-offer";
        this._jsOnlyIceRestartRemoteOffer = true;
        this._refreshIceRole();
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (normalized.type === "answer" && this._jsOnlyIceRestartOfferPending) {
        const previousState = this._signalingState;
        addRenegotiatedRemoteCandidates(this, normalized);
        const remoteDescription = normalized;
        setPendingRemoteDescription(this, markJsOnlyIceRestart(remoteDescription));
        commitLocalDescription(this);
        commitRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(remoteDescription);
        this._signalingState = "stable";
        this._jsOnlyIceRestartOfferPending = false;
        // A restartIce() call made after this offer still needs its own offer.
        if (!this._restartIceRequested) this._clearIceRestartRequest();
        this._refreshIceRole();
        assignDataChannelIdsFromDtlsRole(this);
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (normalized.type === "offer" && this._shouldApplyDataOnlyRemoteOffer(normalized)) {
        const previousState = this._signalingState;
        addRenegotiatedRemoteCandidates(this, normalized);
        setPendingRemoteDescription(this, normalized);
        pairWithRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        this._syncSignalingStateFromDescriptions();
        this._refreshIceRole();
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (normalized.type === "answer" && this._shouldApplyDataOnlyRemoteAnswer(normalized)) {
        const previousState = this._signalingState;
        addRenegotiatedRemoteCandidates(this, normalized);
        const remoteDescription = normalized;
        setPendingRemoteDescription(this, remoteDescription);
        commitLocalDescription(this);
        commitRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(remoteDescription);
        this._syncSignalingStateFromDescriptions();
        this._refreshIceRole();
        assignDataChannelIdsFromDtlsRole(this);
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (
        !hasDataMediaSection(normalized) &&
        (!this._hasDataTransport() || rejectsDataMediaSection(normalized))
      ) {
        const previousState = this._signalingState;
        if (normalized.type === "offer") {
          // This offer replaces one that native already knows.
          if (hasDataMediaSection(this._pendingRemoteDescription)) {
            this._rollbackNativeOffer();
            this._discardRemoteOfferCandidates();
          }
          rollbackLocalDescription(this);
          setPendingRemoteDescription(this, normalized);
        } else if (normalized.type === "answer") {
          commitLocalDescription(this);
          commitRemoteDescription(this, normalized);
        } else {
          setPendingRemoteDescription(this, normalized);
        }
        pairWithRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        if (normalized.type === "offer") {
          this._signalingState = "have-remote-offer";
        } else if (normalized.type === "answer") {
          this._signalingState = "stable";
        }
        this._refreshIceRole();
        this._updateSctpTransport();
        if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
        await nextTask();
        return;
      }
      if (
        normalized.type === "offer" &&
        this._signalingState === "have-remote-offer" &&
        this._isDataNegotiated() &&
        !(
          this._supportsNativeIceRestart() &&
          hasDifferentIceCredentials(normalized, this._pendingRemoteDescription)
        )
      ) {
        addRenegotiatedRemoteCandidates(this, normalized);
        setPendingRemoteDescription(this, normalized);
        pairWithRemoteDescription(this, this._remoteDescription);
        this._canTrickleIceCandidates = hasTrickleIceOption(normalized);
        this._refreshIceRole();
        this._updateSctpTransport();
        await nextTask();
        return;
      }
      const remoteDescription = normalized;
      const previousSignalingState = this._signalingState;
      let suppressedNativeSignalingState = null;
      let nativeRemoteDescription = remoteDescription;
      const parsedDescription = parseSdpMediaSections(normalized.sdp);
      const suppliedCandidates = extractIceCandidatesFromDescription(normalized).filter(
        (candidate) => isDataTransportCandidate(parsedDescription, candidate),
      );
      const deferredCandidatesForNative = normalized.type === "offer" ? suppliedCandidates : [];
      let candidatesForwarded = 0;
      if (deferredCandidatesForNative.length > 0) {
        nativeRemoteDescription = stripIceCandidateLinesFromDescription(remoteDescription);
      } else if (suppliedCandidates.length > 0) {
        // An answer keeps its candidates, so that native rejects an invalid one
        // together with the description.
        const limited = limitIceCandidateLinesInDescription(
          remoteDescription,
          MAX_REMOTE_ICE_CANDIDATES,
        );
        nativeRemoteDescription = limited.description;
        candidatesForwarded = limited.count;
      }
      const restarted = this._setNativeRemoteDescription(nativeRemoteDescription);
      const replaced = this._supportsNativeIceRestart()
        ? restarted
        : this._pendingRemoteDescription &&
          hasDifferentIceCredentials(this._remoteDescription, remoteDescription);
      if (replaced) {
        this._pendingRemoteCandidatesForNative = [];
        this._remoteCandidatesForwardedToNative = 0;
        this._remoteIceCandidates = [];
        this._pairedPeer = null;
      }
      this._remoteCandidatesForwardedToNative += candidatesForwarded;
      queuePendingRemoteCandidatesForNative(this, deferredCandidatesForNative);
      for (const candidate of suppliedCandidates) rememberRemoteIceCandidate(this, candidate);
      this._canTrickleIceCandidates = hasTrickleIceOption(remoteDescription);
      this._remoteDescription = new RTCSessionDescription(remoteDescription);
      this._iceTransport()?._retainRemoteGeneration();
      pairWithRemoteDescription(this, this._remoteDescription);
      this._syncStatesFromNative();
      if (normalized.type === "offer") {
        rollbackLocalDescription(this);
        setPendingRemoteDescription(this, this._remoteDescription);
        this._syncSignalingStateFromDescriptions();
      } else if (normalized.type === "answer") {
        commitLocalDescription(this);
        commitRemoteDescription(this, this._remoteDescription);
        this._syncSignalingStateFromDescriptions();
      } else {
        setPendingRemoteDescription(this, this._remoteDescription);
        this._provisionalAnswerApplied = true;
        this._syncSignalingStateFromDescriptions();
        this._updateSctpTransport();
      }
      this._refreshIceRole();
      assignDataChannelIdsFromDtlsRole(this);
      if (previousSignalingState !== this._signalingState) {
        suppressedNativeSignalingState = this._signalingState;
        this._suppressNextNativeSignalingState = suppressedNativeSignalingState;
        this._dispatchSignalingStateChange();
      }
      if (normalized.type !== "offer") {
        this._flushPendingRemoteCandidatesForNative();
      }
      await nextTask();
      if (
        suppressedNativeSignalingState !== null &&
        this._suppressNextNativeSignalingState === suppressedNativeSignalingState
      ) {
        this._suppressNextNativeSignalingState = null;
      }
    } catch (error) {
      throw mapNativeError(error, "InvalidStateError");
    }
  }

  async addIceCandidate(candidate: unknown = null, ...callbacks: unknown[]) {
    const normalized = normalizeAddIceCandidateInput(candidate);
    return withLegacyCallbacks(callbacks, async () => {
      this._assertNotClosed();
      return this._chainOperation(() => addIceCandidate(this, normalized));
    });
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._nativeEvents.clear();
    closeOperations(this);
    unregisterLocalDescriptionsForPairing(this);
    const nativePeer = this._native;
    if (nativePeer) {
      try {
        nativePeer.close();
      } catch {
        // JS-visible close state is already final; native teardown is best-effort.
      }
    }
    this._connectionState = "closed";
    this._iceConnectionState = "closed";
    this.#pendingIceCompletion = null;
    this._iceTransport()?._select(null);
    this._deferredIceEvents = [];
    this._pendingDataChannelEvents.clear();
    this._closedUnclaimedChannels.clear();
    this._closedBeforeListener.clear();
    this._pendingNativeDataChannelEvents.clear();
    this._nonstandardLocalIceCredentials = null;
    this._signalingState = "closed";
    this._updateSctpTransport();
    for (const channel of this._channels.values()) {
      if (channel.readyState !== "closed") channel._handleClose();
    }
    // W3C close() sets the signaling, ICE, and connection states without firing events.
    this._lastDispatchedSignalingState = "closed";
    this._lastDispatchedIceConnectionState = "closed";
    this._lastDispatchedConnectionState = "closed";
  }

  _refreshIceRole() {
    // The first negotiation decides, and later ones keep the role.
    const negotiated = this._isDataNegotiated();
    if (this._iceRole !== "unknown" && (negotiated || this._iceConnectionState !== "new")) return;
    if (this._localDescription?.type === "offer" && isAnswer(this._remoteDescription)) {
      this._iceRole = "controlling";
      return;
    }
    if (this._remoteDescription?.type === "offer" && isAnswer(this._localDescription)) {
      this._iceRole = "controlled";
      return;
    }
    this._iceRole = "unknown";
  }

  _iceTransport() {
    return this._sctpTransport?.transport?.iceTransport || null;
  }

  _pairExistingDataChannels() {
    return pairExistingDataChannels(this);
  }

  _pairDataChannelById(channel: RTCDataChannel, id: number | null) {
    return pairDataChannelById(this, channel, id);
  }

  // Native events do not keep Node running. Hold the event loop while an
  // applied offer and answer are connecting and while the connection is open.
  _updateEventLoopHold() {
    let needed: "connecting" | "open" | null = null;
    if (this._closed || this._selfRemoteDescription) needed = null;
    else if (this._connectionState === "connected" || this._connectionState === "disconnected") {
      // ICE either recovers a disconnected transport or reports it as failed.
      needed = "open";
    } else if (
      (this._connectionState === "new" || this._connectionState === "connecting") &&
      this._sctpTransport?.state === "connecting" &&
      (this._provisionalAnswerApplied || this._isDataNegotiated())
    ) {
      needed = "connecting";
    }
    if (needed === this._eventLoopHoldReason) return;
    this._eventLoopHoldReason = needed;
    this._eventLoopHold?.release();
    this._eventLoopHold = needed ? holdEventLoop(this, needed) : null;
  }

  _updateSctpTransport() {
    this._refreshSctpTransport();
    this._updateEventLoopHold();
  }

  _refreshSctpTransport() {
    if (!this._hasDataTransport()) {
      this._sctpConnectedTransitionReady = false;
      const detached = this._sctpTransport;
      this._sctpTransport = null;
      if (detached) {
        this._nativeEvents.retain(detached, false);
        this._nativeEvents.retain(detached.transport, false);
        this._nativeEvents.retain(detached.transport.iceTransport, false);
      }
      return;
    }

    if (!this._sctpTransport) this._sctpTransport = new RTCSctpTransport(kInternalConstruct, this);
    // For an application section libdatachannel reports Connected only once
    // the SCTP association is up. ICE alone cannot establish or close SCTP.
    const closed =
      this._closed ||
      this._connectionState === "closed" ||
      this._remoteTransportClosed ||
      this._associationFailed;
    const shouldConnect =
      !closed &&
      // An association ends as closed. It never goes back to connecting.
      (this._sctpTransport.state === "connected" ||
        (this._native?.connectionState === "connected" &&
          this._hasNegotiatedDataTransport() &&
          !this._selfRemoteDescription &&
          this._operationsPending === 0));
    let connected = shouldConnect;
    if (closed || !shouldConnect) this._sctpConnectedTransitionReady = false;
    if (
      shouldConnect &&
      this._sctpTransport.state !== "connected" &&
      !this._sctpConnectedTransitionReady
    ) {
      this._scheduleSctpConnectedTransition();
      connected = false;
    }
    const maxChannels = connected ? this._currentSctpMaxChannels() : null;
    if (maxChannels !== null && this._sctpTransport.state !== "connected") {
      for (const channel of this._channels.values()) {
        if (!channel._createdLocally || channel.readyState !== "connecting") continue;
        if (exceedsStreamLimit(channel, maxChannels)) failChannelCreation(channel);
      }
    }
    this._sctpTransport._setLimits({
      maxMessageSize: this._currentSctpMaxMessageSize(),
      maxChannels,
    });
    // SCTP runs on DTLS, so it connects after DTLS and closes before it.
    const transport = this._sctpTransport;
    if (!closed) {
      transport.transport._carriesAssociation = connected;
      transport.transport._dispatchStateChange();
      if (this._closed) return;
    }
    transport._setState(closed ? "closed" : connected ? "connected" : "connecting");
    transport.transport._dispatchStateChange();
    if (connected) {
      this._scheduleDataChannelOpenRepair();
    }
  }

  _scheduleSctpConnectedTransition() {
    if (this._sctpConnectedTransitionScheduled) return;
    this._sctpConnectedTransitionScheduled = true;
    setImmediate(() => {
      this._sctpConnectedTransitionScheduled = false;
      if (this._closed || !this._sctpTransport) return;
      this._sctpConnectedTransitionReady = true;
      this._updateSctpTransport();
    });
  }

  // Channels open after the state change of their transport.
  _finishSctpConnectedTransition() {
    if (!this._sctpConnectedTransitionScheduled || !this._sctpTransport) return;
    this._sctpConnectedTransitionReady = true;
    this._updateSctpTransport();
  }

  _hasNegotiatedDataTransport() {
    return (
      hasDataMediaSection(this._localDescription) && hasDataMediaSection(this._remoteDescription)
    );
  }

  _flushPendingRemoteCandidatesForNative() {
    return flushPendingRemoteCandidatesForNative(this);
  }

  _chainOperation<T>(operation: () => Promise<T>): Promise<T> {
    return chainOperation(this, operation);
  }

  _afterOperationsIdle(callback: () => void) {
    return afterOperationsIdle(this, callback);
  }

  _shouldDeferIceEvent(event: NativeEvent | DeferredIceEvent) {
    if (this._processingDeferredIceEvent) return false;
    // The native dispatcher already queues each snapshot separately. Hold it
    // only behind pending signaling or earlier snapshots in the same FIFO.
    if (!this._operationsPending && !this._deferredIceEvents.length) return false;
    return (
      event.type === "localcandidate" ||
      event.type === "icegatheringstatechange" ||
      event.type === "iceconnectionstatechange" ||
      event.type === "connectionstatechange"
    );
  }

  _scheduleDeferredIceEventFlush() {
    if (this._iceEventFlushScheduled) return;
    // An ICE restart can drop the events that the callbacks still wait for.
    if (!this._deferredIceEvents.length && !this._iceEventIdleCallbacks.length) return;
    this._iceEventFlushScheduled = true;
    setImmediate(() => {
      this._iceEventFlushScheduled = false;
      if (this._closed) {
        this._deferredIceEvents = [];
        this._flushIceEventIdleCallbacks();
        return;
      }
      if (this._operationsPending > 0) {
        this._scheduleDeferredIceEventFlush();
        return;
      }
      const event = this._deferredIceEvents.shift();
      this._processingDeferredIceEvent = true;
      try {
        if (event) this._handleNativeEvent(event);
      } finally {
        this._processingDeferredIceEvent = false;
      }
      if (this._deferredIceEvents.length) this._scheduleDeferredIceEventFlush();
      else this._flushIceEventIdleCallbacks();
    });
  }

  _hasPendingDeferredIceEvents() {
    return (
      this._deferredIceEvents.length > 0 ||
      this._iceEventFlushScheduled ||
      this._processingDeferredIceEvent
    );
  }

  _isIceConnecting() {
    return this._iceConnectionState === "new" || this._iceConnectionState === "checking";
  }

  _afterDeferredIceEventsFlushed(callback: () => void) {
    if (this._closed || !this._hasPendingDeferredIceEvents()) {
      setImmediate(callback);
      return;
    }
    this._iceEventIdleCallbacks.push(callback);
    this._scheduleDeferredIceEventFlush();
  }

  _flushIceEventIdleCallbacks() {
    if (this._hasPendingDeferredIceEvents()) return;
    const callbacks = this._iceEventIdleCallbacks.splice(0);
    for (const callback of callbacks) setImmediate(callback);
  }

  _queueSyntheticIceRestartGathering() {
    const hasGatheringStateEvent = this._deferredIceEvents.some(
      (event) => event.type === "icegatheringstatechange",
    );
    if (hasGatheringStateEvent) return;
    this._deferredIceEvents.push(
      { type: "icegatheringstatechange", state: "gathering" },
      { type: "icegatheringstatechange", state: "complete" },
    );
  }

  _scheduleSctpTransportUpdate() {
    if (this._sctpTransportUpdateScheduled) return;
    this._sctpTransportUpdateScheduled = true;
    setImmediate(() => {
      this._sctpTransportUpdateScheduled = false;
      this._updateSctpTransport();
    });
  }

  _scheduleDataChannelOpenRepair() {
    if (this._closed || this._dataChannelOpenRepairScheduled) return;
    if (this._sctpTransport?.state !== "connected") return;
    const now = Date.now();
    if (!this._dataChannelOpenRepairDeadline) {
      this._dataChannelOpenRepairDeadline = now + DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS;
    }
    if (now >= this._dataChannelOpenRepairDeadline) {
      // The next channel or state change starts a new round.
      this._dataChannelOpenRepairDeadline = 0;
      return;
    }
    this._dataChannelOpenRepairScheduled = true;
    setTimeout(() => {
      this._dataChannelOpenRepairScheduled = false;
      if (this._closed || this._sctpTransport?.state !== "connected") return;
      let hasConnectingChannel = false;
      for (const channel of this._channels.values()) {
        if (channel.readyState === "connecting") {
          hasConnectingChannel = true;
          channel._repairMissedOpenEvent();
        }
      }
      if (hasConnectingChannel) {
        this._scheduleDataChannelOpenRepair();
      } else {
        this._dataChannelOpenRepairDeadline = 0;
      }
    }, DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS);
  }

  _hasPendingDataChannelEventForId(id: number) {
    for (const channel of this._pendingDataChannelEvents.keys()) {
      if (channel._effectiveId() === id) return true;
    }
    return false;
  }

  // Only open channels are limited by the SCTP streams, so closed ones must not
  // pile up while nothing listens for them.
  _handleCloseBeforeAnnouncement(channel: RTCDataChannel) {
    if (this._hasEventConsumer("datachannel")) {
      // The listener is about to run. Counting the channel could pause the peer.
      this._closedBeforeListener.add(channel);
    } else {
      this._holdUnclaimedDataChannel(channel);
    }
  }

  // Keeps a closed channel for a later listener only if it has messages.
  _holdUnclaimedDataChannel(channel: RTCDataChannel) {
    if (channel._queuedNativeEvents.some(({ type }) => type === "message")) {
      this._closedUnclaimedChannels.add(channel);
      this._receiveWindow.addClosedChannel(channel);
    } else {
      this._dropUnclaimedDataChannel(channel);
    }
  }

  _dropUnclaimedDataChannel(channel: RTCDataChannel) {
    this._closedUnclaimedChannels.delete(channel);
    this._pendingDataChannelEvents.delete(channel);
    channel._handleClose();
  }

  _dropUnclaimedDataChannels(isEnough: () => boolean) {
    if (this._hasEventConsumer("datachannel")) return;
    for (const channel of this._closedUnclaimedChannels) {
      if (isEnough()) return;
      this._dropUnclaimedDataChannel(channel);
    }
  }

  _hasSettledDataChannelAnnouncement(id: number | null) {
    if (id == null) return false;
    if (this._hasPendingDataChannelEventForId(id)) return false;
    for (const channel of this._channels.values()) {
      if (!channel._createdLocally && channel.readyState !== "closed" && channel.id === id) {
        return true;
      }
    }
    return false;
  }

  _afterDataChannelAnnouncementSettled(id: number | null, callback: (settled: boolean) => void) {
    const deadline = Date.now() + DATA_CHANNEL_ANNOUNCEMENT_WAIT_TIMEOUT_MS;
    const poll = () => {
      const settled = this._hasSettledDataChannelAnnouncement(id);
      if (
        settled ||
        this._closed ||
        !this._hasEventConsumer("datachannel") ||
        Date.now() >= deadline
      ) {
        setImmediate(() => callback(settled));
        return;
      }
      this._scheduleDataChannelFlush();
      setTimeout(poll, DATA_CHANNEL_ANNOUNCEMENT_WAIT_INTERVAL_MS);
    };
    setImmediate(poll);
  }

  _currentSctpMaxMessageSize() {
    // The transport exists before the first offer/answer exchange completes.
    if (
      !hasDataMediaSection(this._localDescription) ||
      !hasDataMediaSection(this._remoteDescription)
    ) {
      return INITIAL_SCTP_MAX_MESSAGE_SIZE;
    }
    const localLimit =
      maxMessageSizeFromSdp(this._localDescription) || DEFAULT_SCTP_MAX_MESSAGE_SIZE;
    const remoteLimit = maxMessageSizeFromSdp(this._remoteDescription);
    if (remoteLimit === null) return Math.min(INITIAL_SCTP_MAX_MESSAGE_SIZE, localLimit);
    if (remoteLimit === 0) return localLimit || Number.POSITIVE_INFINITY;
    return localLimit === 0 ? remoteLimit : Math.min(remoteLimit, localLimit);
  }

  _currentSctpMaxChannels() {
    if (this._selfRemoteDescription || this._native?.connectionState !== "connected") return null;
    const maxId = Number(this._native.maxDataChannelId);
    return Number.isFinite(maxId) && maxId >= 0 ? maxId + 1 : LIBDATACHANNEL_SCTP_MAX_CHANNELS;
  }

  _syncSignalingStateFromDescriptions() {
    return syncSignalingStateFromDescriptions(this);
  }

  _dispatchSignalingStateChange() {
    this._lastDispatchedSignalingState = this._signalingState;
    this.dispatchEvent(makeEvent("signalingstatechange"));
  }

  // States can be synchronized from native without an event, so compare with
  // the last dispatched value; the events fire only when the state changes.
  _dispatchConnectionStateChange() {
    if (this._connectionState === this._lastDispatchedConnectionState) return;
    this._lastDispatchedConnectionState = this._connectionState;
    this.dispatchEvent(makeEvent("connectionstatechange"));
  }

  // A restart can begin while the previous generation is still gathering.
  _dispatchIceGatheringStateChange() {
    if (this._iceGatheringState === this._lastDispatchedIceGatheringState) return;
    this._lastDispatchedIceGatheringState = this._iceGatheringState;
    this._iceTransport()?.dispatchEvent(makeEvent("gatheringstatechange"));
    this.dispatchEvent(makeEvent("icegatheringstatechange"));
  }

  _dispatchIceConnectionStateChange() {
    if (this._iceConnectionState === this._lastDispatchedIceConnectionState) return;
    this._lastDispatchedIceConnectionState = this._iceConnectionState;
    this.dispatchEvent(makeEvent("iceconnectionstatechange"));
  }

  // libdatachannel reports Closed when the remote peer ends DTLS/SCTP, but W3C
  // reserves "closed" for close() on this object. Report the terminal states a
  // browser reaches after its peer closes; see docs/divergences.md.
  _fromNativeConnectionState(state: RTCPeerConnectionState): RTCPeerConnectionState {
    if (state !== "closed" || this._closed) return state;
    this._remoteTransportClosed = true;
    return "failed";
  }

  // libjuice reports completion on nomination. The WebRTC transport stays
  // connected until both sides have finished gathering for that generation.
  _iceGenerationFinished(localUfrag: string, remoteUfrag: string) {
    if (
      this._iceGatheringState !== "complete" ||
      this._iceTransport()?.getLocalParameters()?.usernameFragment !== localUfrag
    )
      return false;
    const { sessionLines, mediaSections } = parseSdpMediaSections(this._remoteDescription?.sdp);
    const section = mediaSections.find(
      (entry) => entry.startLine.startsWith("m=application ") && entry.iceUfrag === remoteUfrag,
    );
    return Boolean(
      section &&
        (this._canTrickleIceCandidates === false ||
          sessionLines.includes("a=end-of-candidates") ||
          section.lines.includes("a=end-of-candidates")),
    );
  }

  _scheduleIceCompletion() {
    const pending = this.#pendingIceCompletion;
    if (!pending || !this._iceGenerationFinished(pending.localUfrag, pending.remoteUfrag)) return;
    this._afterDeferredIceEventsFlushed(() => {
      if (
        this._closed ||
        this._operationsPending ||
        this.#pendingIceCompletion !== pending ||
        this._iceConnectionState !== "connected" ||
        !this._iceGenerationFinished(pending.localUfrag, pending.remoteUfrag)
      )
        return;
      this.#pendingIceCompletion = null;
      this._iceConnectionState = "completed";
      this._iceTransport()?._dispatchChanges(false, true);
      if (!this._closed) this._dispatchIceConnectionStateChange();
    });
  }

  _fromNativeIceConnectionState(state: RTCIceConnectionState): RTCIceConnectionState {
    if (state !== "closed" || this._closed) return state;
    this._remoteTransportClosed = true;
    // Native closes the transport after ICE has failed; the failure stands.
    return this._iceConnectionState === "failed" ? "failed" : "disconnected";
  }

  _ensureIceRestartCredentials() {
    if (!this._pendingIceRestartCredentials) {
      this._pendingIceRestartCredentials = createIceRestartCredentials();
    }
    return this._pendingIceRestartCredentials;
  }

  _setNonstandardLocalIceCredentials(credentials: unknown) {
    this._assertNotClosed();
    if (credentials === null || typeof credentials !== "object") {
      throw new TypeError("ICE credentials must be an object");
    }
    const iceUfrag = (credentials as { iceUfrag?: unknown }).iceUfrag;
    const icePwd = (credentials as { icePwd?: unknown }).icePwd;
    if (typeof iceUfrag !== "string" || iceUfrag.length < 4) {
      throw new TypeError("iceUfrag must contain at least 4 characters");
    }
    if (typeof icePwd !== "string" || icePwd.length < 22) {
      throw new TypeError("icePwd must contain at least 22 characters");
    }
    if (byteLength(iceUfrag) > 256 || byteLength(icePwd) > 256) {
      throw new TypeError("ICE credentials must not exceed 256 bytes");
    }
    if (!/^[A-Za-z0-9+/]+$/.test(iceUfrag) || !/^[A-Za-z0-9+/]+$/.test(icePwd)) {
      throw new TypeError("ICE credentials may contain only ASCII letters, digits, +, or /");
    }
    if (!this._canApplyNativeIceCredentials()) {
      throw makeDOMException(
        "Explicit local ICE credentials must be set before the first local description",
        "InvalidStateError",
      );
    }
    this._nonstandardLocalIceCredentials = { iceUfrag, icePwd };
    // Descriptions with other credentials no longer match.
    this._lastCreatedOffer = null;
    this._lastCreatedAnswer = null;
  }

  _createNativeDescription(type: "offer" | "answer") {
    const native = this._ensureNativePeerConnection();
    const description = type === "offer" ? native.createOffer() : native.createAnswer();
    const credentials = this._nonstandardLocalIceCredentials;
    return this._alignLocalDescription(
      new RTCSessionDescription({
        type,
        sdp: credentials ? rewriteIceCredentials(description.sdp, credentials) : description.sdp,
      }),
    );
  }

  _alignLocalDescription(description: SessionDescriptionType) {
    return alignMediaSections(
      description,
      description.type === "offer" ? this._currentLocalDescription : this._remoteDescription,
    );
  }

  _createNativeOffer() {
    return this._createNativeDescription("offer");
  }

  _createNativeAnswer() {
    return this._createNativeDescription("answer");
  }

  // The remote offer has no data section, so nothing in it is accepted.
  _createAnswerWithoutData() {
    const { sessionLines } = parseSdpMediaSections(this._remoteDescription?.sdp);
    const sdp = `${sessionLines.join("\r\n")}\r\n`;
    return this._alignLocalDescription(new RTCSessionDescription({ type: "answer", sdp }));
  }

  _isDataNegotiated() {
    return (
      hasDataMediaSection(this._currentLocalDescription) &&
      hasDataMediaSection(this._currentRemoteDescription)
    );
  }

  _hasDataTransport() {
    const [local, remote] = [this._localDescription, this._remoteDescription];
    const settled =
      local &&
      remote &&
      local === this._currentLocalDescription &&
      remote === this._currentRemoteDescription;
    // One side rejected the section of the other.
    if (settled) return this._isDataNegotiated();
    return hasDataMediaSection(local) || hasDataMediaSection(remote);
  }

  // Both sides have to accept the data section. As in Chrome, its channels fail and
  // the transport ends, and a later offer starts another one.
  _endDataTransport() {
    const native = this._native;
    this._nativeEvents.disconnect();
    this._native = null;
    try {
      native?.close();
    } catch {
      // Nothing uses this transport any more; native teardown is best-effort.
    }
    unregisterLocalDescriptionsForPairing(this);
    this._selfRemoteDescription = false;
    this._connectionState = "new";
    this._iceConnectionState = "new";
    this._iceGatheringState = "new";
    this._iceRole = "unknown";
    this.#pendingIceCompletion = null;
    this._remoteTransportClosed = false;
    this._associationFailed = false;
    this._associationEnded = false;
    this._remoteCloseEvents = [];
    this._deferredIceEvents = [];
    this._localIceCandidates = [];
    this._remoteIceCandidates = [];
    this._pendingRemoteCandidatesForNative = [];
    this._remoteCandidatesForwardedToNative = 0;
    this._nativeRemoteIceCredentials = null;
    this._previousIceGeneration = null;
    this._staleIceEventsUntil = [];
    this._suppressNextNativeSignalingState = null;
    this._candidateGatheringFailed = false;
    this._iceRestarted = false;
    this._iceGatheringStateOutdated = false;
    this._lastCreatedOffer = null;
    this._lastCreatedOfferRolledBack = false;
    this._lastCreatedAnswer = null;
    this._provisionalAnswerApplied = false;
    this._jsOnlyIceRestartOfferPending = false;
    this._jsOnlyIceRestartRemoteOffer = false;
    this._clearIceRestartRequest();
    this._pendingNativeDataChannelEvents.clear();
    // Only another channel asks for data again.
    this._localDataChannelCount = 0;
    // Transport state handlers can create channels on the next association.
    const retiring = [...this._channels.values()];
    const sctp = this._sctpTransport;
    this._updateSctpTransport();
    sctp?._retire();
    for (const channel of retiring) {
      if (this._closed) break;
      rejectChannel(channel);
    }
  }

  _dispatchDataTransportEnd() {
    this._dispatchSignalingStateChange();
    this._dispatchIceConnectionStateChange();
    this._dispatchConnectionStateChange();
    this._dispatchIceGatheringStateChange();
  }

  // Native keeps the mid of the data section it negotiated first.
  _nativeDataMid() {
    return dataSectionMid(this._native?.localDescription());
  }

  // Returns whether the description starts a new remote ICE generation next to the current one.
  _setNativeRemoteDescription(description: SessionDescriptionType) {
    const native = this._ensureNativePeerConnection();
    const { sdp } = dataOnlyDescription(description, this._nativeDataMid());
    // Native starts the transport the same way for both kinds of answers.
    const type = isAnswer(description) ? "answer" : description.type;
    const established = this._isDataNegotiated();
    const applied = firstIceParameters(description);
    const isNewGeneration = () =>
      applied?.usernameFragment !== this._nativeRemoteIceCredentials?.iceUfrag ||
      applied?.password !== this._nativeRemoteIceCredentials?.icePwd;
    let restarting = false;
    if (this._supportsNativeIceRestart()) {
      if (type === "offer") {
        // Only one restart can be pending, and this offer replaces it.
        if (this._previousIceGeneration) {
          this._suppressNextNativeSignalingState = "stable";
          native.setRemoteDescription({ type: "rollback", sdp: "" });
          this._restoreIceGeneration();
          // Native already uses the generation of this offer again. If the remote
          // peer offered before, the answer is applied without native as well.
          if (!isNewGeneration() && this._currentRemoteDescription?.type === "offer") return false;
        }
        restarting = isNewGeneration();
      } else if (this._previousIceGeneration) {
        restarting = isNewGeneration();
      }
    }
    const credentials = established && !restarting ? this._nativeRemoteIceCredentials : null;
    native.setRemoteDescription({
      type,
      sdp: credentials ? rewriteIceCredentials(sdp, credentials) : sdp,
    });
    if (type === "offer" && restarting) this._keepIceGeneration();
    if (!credentials && applied) {
      this._nativeRemoteIceCredentials = {
        iceUfrag: applied.usernameFragment,
        icePwd: applied.password,
      };
    }
    if (type === "answer" && this._previousIceGeneration) {
      if (restarting) this._previousIceGeneration = null;
      else {
        // The remote peer did not follow the restart, so native canceled it.
        this._restoreIceGeneration();
        this._withdrawIceRestartOffer();
        this._dispatchIceGatheringStateChange();
      }
    }
    return restarting;
  }

  _rollbackNativeOffer() {
    this._suppressNextNativeSignalingState = "stable";
    try {
      this._ensureNativePeerConnection().setRemoteDescription({ type: "rollback", sdp: "" });
    } catch (error) {
      this._suppressNextNativeSignalingState = null;
      throw error;
    }
    this._restoreIceGeneration();
  }

  // An established ICE generation goes on after the rollback, with the candidates that
  // native already has.
  _discardRemoteOfferCandidates() {
    this._pendingRemoteCandidatesForNative = [];
    if (this._isDataNegotiated()) return;
    this._remoteCandidatesForwardedToNative = 0;
    this._remoteIceCandidates = [];
  }

  // Whether native has to apply this answer to the pending offer. The others
  // leave the transport as it is.
  _startsTransport(answer: SessionDescriptionType) {
    return (
      !this._provisionalAnswerApplied &&
      hasDataMediaSection(answer) &&
      !this._jsOnlyIceRestartRemoteOffer &&
      !this._jsOnlyIceRestartOfferPending &&
      !this._shouldApplyDataOnlyLocalAnswer(answer) &&
      !this._shouldApplyDataOnlyRemoteAnswer(answer)
    );
  }

  _applyProvisionalLocalAnswer(input: SessionDescriptionType) {
    this._discardIceRestartBeforeConnection();
    if (this._setNativeLocalDescription("answer", input)) this._clearIceRestartRequest();
    const description = this._alignLocalDescription(
      new RTCSessionDescription(this._ensureNativePeerConnection().localDescription()),
    );
    const { sdp } = description;
    setPendingLocalDescription(this, new RTCSessionDescription({ type: "pranswer", sdp }));
    this._provisionalAnswerApplied = true;
    this._syncSignalingStateFromDescriptions();
    this._scheduleNativeCandidateGathering();
    this._flushPendingRemoteCandidatesForNative();
    registerAppliedLocalDescription(this, input);
  }

  // The final answer describes the transport that is already in use.
  async _confirmProvisionalLocalAnswer(input: SessionDescriptionType | null) {
    const sdp = this._pendingLocalDescription?.sdp;
    commitRemoteDescription(this);
    commitLocalDescription(this, new RTCSessionDescription({ type: "answer", sdp }));
    this._provisionalAnswerApplied = false;
    this._syncStatesFromNative();
    registerAppliedLocalDescription(this, input);
    this._dispatchSignalingStateChange();
    await nextTask();
  }

  // Native ICE restarts alongside the connected generation and needs a second port.
  _supportsNativeIceRestart() {
    const { enableIceUdpMux, portRange } = this._nonstandardConfiguration;
    if (enableIceUdpMux || (portRange && portRange.min === portRange.max)) return false;
    return this._isDataNegotiated();
  }

  _keepIceGeneration() {
    this._previousIceGeneration = {
      localCandidates: this._localIceCandidates,
      gatheringState: this._iceGatheringState,
      gatheringStateOutdated: this._iceGatheringStateOutdated,
      remoteCredentials: this._nativeRemoteIceCredentials,
      remoteCandidates: this._remoteIceCandidates,
      remoteCandidatesForwarded: this._remoteCandidatesForwardedToNative,
    };
  }

  // Native went back to the previous generation.
  _restoreIceGeneration() {
    const previous = this._previousIceGeneration;
    if (!previous || !this._native) return;
    this._previousIceGeneration = null;
    this._localIceCandidates = previous.localCandidates;
    this._nativeRemoteIceCredentials = previous.remoteCredentials;
    // A restart by the remote peer began with another list.
    if (this._remoteIceCandidates !== previous.remoteCandidates) {
      this._remoteIceCandidates = previous.remoteCandidates;
      this._remoteCandidatesForwardedToNative = previous.remoteCandidatesForwarded;
    }
    this._ignoreStaleIceEvents("stable");
    this._iceGatheringState = previous.gatheringState;
    this._iceGatheringStateOutdated = previous.gatheringStateOutdated;
    if (previous.gatheringState !== "complete" || previous.gatheringStateOutdated)
      this._replayIceGathering(this._native);
  }

  // The answered offer describes the generation that stays in use.
  _withdrawIceRestartOffer() {
    const current = firstIceParameters(this._currentLocalDescription);
    const offer = this._pendingLocalDescription;
    if (!current || !offer) return;
    const { type, sdp } = stripIceCandidateLinesFromDescription(offer);
    let description = new RTCSessionDescription({
      type,
      sdp: rewriteIceCredentials(sdp, {
        iceUfrag: current.usernameFragment,
        icePwd: current.password,
      }),
    });
    for (const candidate of this._localIceCandidates) {
      description = appendRemoteCandidateToDescription(description, candidate);
    }
    setPendingLocalDescription(this, description);
  }

  // The events of a generation that a restart interrupted were dropped.
  _replayIceGathering(native: NativePeerConnection) {
    const state = native.iceGatheringState;
    if (state === "new") return;
    const target = "peerconnection";
    this._deferredIceEvents.push({ target, type: "icegatheringstatechange", state: "gathering" });
    for (const { candidate, sdpMid } of extractIceCandidatesFromDescription(
      native.localDescription(),
    )) {
      if (this._localIceCandidates.some((known) => known.candidate === candidate)) continue;
      this._deferredIceEvents.push({
        target,
        type: "localcandidate",
        candidate: { candidate, sdpMid: sdpMid ?? "0" },
      });
    }
    if (state === "complete") {
      this._deferredIceEvents.push({ target, type: "icegatheringstatechange", state });
    }
    this._scheduleDeferredIceEventFlush();
  }

  _ignoreStaleIceEvents(nativeSignalingState: string) {
    this._candidateGatheringFailed = false;
    this._deferredIceEvents = this._deferredIceEvents.filter(
      (event) =>
        event !== gatheringFailure &&
        event.type !== "localcandidate" &&
        event.type !== "icegatheringstatechange",
    );
    this._staleIceEventsUntil.push(nativeSignalingState);
  }

  // Returns whether the description starts a new local ICE generation.
  _setNativeLocalDescription(type: string, description: SessionDescriptionType | null) {
    const native = this._ensureNativePeerConnection();
    if (type !== "offer") {
      const restarting = this._previousIceGeneration !== null;
      native.setLocalDescription(type, this._nonstandardLocalIceCredentials ?? undefined);
      this._nonstandardLocalIceCredentials = null;
      if (restarting) {
        this._previousIceGeneration = null;
        this._startIceGeneration("stable");
      }
      return restarting;
    }
    let credentials: IceCredentials | undefined;
    if (!description) {
      if (this._iceRestartPending) credentials = this._ensureIceRestartCredentials();
    } else if (hasDifferentIceCredentials(description, this._localDescription)) {
      const parameters = firstIceParameters(description);
      if (parameters)
        credentials = { iceUfrag: parameters.usernameFragment, icePwd: parameters.password };
    }
    if (credentials && native.signalingState === "have-local-offer") {
      // Native ignores another offer until the pending one is rolled back. It can
      // still wait for an answer that was applied without native.
      native.setLocalDescription("rollback");
      this._restoreIceGeneration();
      const current = firstIceParameters(this._currentLocalDescription);
      if (current?.usernameFragment === credentials.iceUfrag) credentials = undefined;
    }
    native.setLocalDescription(type, credentials);
    if (!credentials) return false;
    this._keepIceGeneration();
    this._startIceGeneration("have-local-offer");
    return true;
  }

  _startIceGeneration(nativeSignalingState: string) {
    this._iceRestarted = true;
    this._iceGatheringStateOutdated = true;
    this._localIceCandidates = [];
    this._ignoreStaleIceEvents(nativeSignalingState);
    this._applyNativeIceConfiguration();
  }

  // Configuration changes since the last generation apply to the next one.
  _applyNativeIceConfiguration() {
    this._native?.setIceConfiguration({
      iceServers: supportedIceServers(this._configuration.iceServers),
      iceTransportPolicy: this._configuration.iceTransportPolicy,
    });
  }

  _localOfferInit(type: string, description: SessionDescriptionType | null) {
    if (type !== "offer" || !this._canApplyNativeIceCredentials()) return undefined;
    if (this._iceRestartPending) return this._ensureIceRestartCredentials();
    const parameters = this._lastCreatedOfferRolledBack ? firstIceParameters(description) : null;
    return parameters
      ? { iceUfrag: parameters.usernameFragment, icePwd: parameters.password }
      : undefined;
  }

  _canApplyNativeIceCredentials() {
    return (
      this._iceGatheringState === "new" &&
      !hasDataMediaSection(this._pendingLocalDescription) &&
      !this._isDataNegotiated()
    );
  }

  _isJsOnlyIceRestartRemoteOffer(description: DescriptionInput, explicitMarker: boolean) {
    if (explicitMarker) return true;
    if (description.type !== "offer" || !this._currentRemoteDescription) return false;
    if (!hasDataMediaSection(description) || !hasDataMediaSection(this._currentRemoteDescription)) {
      return false;
    }
    if (this._supportsNativeIceRestart()) return false;
    return hasDifferentIceCredentials(description, this._currentRemoteDescription);
  }

  _shouldApplyDataOnlyLocalOffer(description: SessionDescriptionType | null) {
    return (
      !this._iceRestartPending &&
      (this._signalingState === "stable" ||
        // This replaces an offer that native does not know about either.
        (this._signalingState === "have-local-offer" &&
          this._native?.signalingState === "stable")) &&
      this._currentLocalDescription?.type === "offer" &&
      this._currentRemoteDescription?.type === "answer" &&
      hasDataMediaSection(this._currentLocalDescription) &&
      hasDataMediaSection(this._currentRemoteDescription) &&
      (!description ||
        (hasDataMediaSection(description) &&
          !hasDifferentIceCredentials(description, this._currentLocalDescription)))
    );
  }

  _shouldApplyDataOnlyLocalAnswer(description: SessionDescriptionType | null) {
    return (
      this._pendingRemoteDescription?.type === "offer" &&
      this._currentRemoteDescription?.type === "offer" &&
      this._currentLocalDescription?.type === "answer" &&
      hasDataMediaSection(this._pendingRemoteDescription) &&
      hasDataMediaSection(this._currentRemoteDescription) &&
      hasDataMediaSection(this._currentLocalDescription) &&
      !hasDifferentIceCredentials(this._pendingRemoteDescription, this._currentRemoteDescription) &&
      (!description ||
        (hasDataMediaSection(description) &&
          !hasDifferentIceCredentials(description, this._currentLocalDescription)))
    );
  }

  _shouldApplyDataOnlyRemoteOffer(description: SessionDescriptionType | null) {
    return (
      this._signalingState === "stable" &&
      this._currentRemoteDescription?.type === "offer" &&
      this._currentLocalDescription?.type === "answer" &&
      hasDataMediaSection(description) &&
      hasDataMediaSection(this._currentRemoteDescription) &&
      hasDataMediaSection(this._currentLocalDescription) &&
      !hasDifferentIceCredentials(description, this._currentRemoteDescription)
    );
  }

  _shouldApplyDataOnlyRemoteAnswer(description: SessionDescriptionType | null) {
    return (
      this._pendingLocalDescription?.type === "offer" &&
      this._currentLocalDescription?.type === "offer" &&
      this._currentRemoteDescription?.type === "answer" &&
      hasDataMediaSection(description) &&
      hasDataMediaSection(this._pendingLocalDescription) &&
      hasDataMediaSection(this._currentLocalDescription) &&
      hasDataMediaSection(this._currentRemoteDescription) &&
      !hasDifferentIceCredentials(this._pendingLocalDescription, this._currentLocalDescription) &&
      !hasDifferentIceCredentials(description, this._currentRemoteDescription)
    );
  }

  // Only a negotiated ICE generation can restart. Once gathering has started,
  // the native credentials of the initial offer stay in use.
  _discardIceRestartBeforeConnection() {
    if (this._canApplyNativeIceCredentials()) return;
    if (!this._isDataNegotiated()) this._clearIceRestartRequest();
  }

  _clearIceRestartRequest() {
    this._iceRestartPending = false;
    this._restartIceRequested = false;
    this._pendingIceRestartCredentials = null;
  }

  _assertNotClosed() {
    if (this._closed) throw makeDOMException("RTCPeerConnection is closed", "InvalidStateError");
  }

  async _applyJsOnlyLocalAnswer(description: SessionDescriptionType | null) {
    const previousState = this._signalingState;
    const localDescription = markJsOnlyIceRestart(new RTCSessionDescription(description));
    commitRemoteDescription(this);
    commitLocalDescription(this, localDescription);
    registerLocalDescriptionForPairing(this);
    this._jsOnlyIceRestartRemoteOffer = false;
    this._clearIceRestartRequest();
    this._signalingState = "stable";
    this._refreshIceRole();
    this._updateSctpTransport();
    if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
    await nextTask();
  }

  async _applyDataOnlyLocalOffer(description: SessionDescriptionType | null) {
    const previousState = this._signalingState;
    const localDescription = new RTCSessionDescription(description);
    setPendingLocalDescription(this, localDescription);
    registerLocalDescriptionForPairing(this);
    this._syncSignalingStateFromDescriptions();
    this._refreshIceRole();
    this._updateSctpTransport();
    if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
    await nextTask();
  }

  async _applyDataOnlyLocalAnswer(description: SessionDescriptionType | null) {
    const previousState = this._signalingState;
    const localDescription = new RTCSessionDescription(description);
    commitRemoteDescription(this);
    commitLocalDescription(this, localDescription);
    registerLocalDescriptionForPairing(this);
    this._syncSignalingStateFromDescriptions();
    this._flushPendingRemoteCandidatesForNative();
    this._refreshIceRole();
    this._updateSctpTransport();
    if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
    await nextTask();
  }

  async _applyNoMediaLocalDescription(description: SessionDescriptionType | null) {
    const previousState = this._signalingState;
    const localDescription = new RTCSessionDescription(description);
    const endsTransport = localDescription.type === "answer" && this._isDataNegotiated();
    if (localDescription.type === "offer") {
      setPendingLocalDescription(this, localDescription);
    } else if (localDescription.type === "answer") {
      commitRemoteDescription(this);
      commitLocalDescription(this, localDescription);
    } else {
      setPendingLocalDescription(this, localDescription);
    }
    registerLocalDescriptionForPairing(this);
    this._signalingState =
      (description as SessionDescriptionType).type === "offer" ? "have-local-offer" : "stable";
    if (endsTransport) {
      this._endDataTransport();
      if (!this._closed) this._dispatchDataTransportEnd();
      await nextTask();
      return;
    }
    this._refreshIceRole();
    this._updateSctpTransport();
    if (previousState !== this._signalingState) this._dispatchSignalingStateChange();
    await nextTask();
  }

  _scheduleNativeCandidateGathering() {
    if (this._closed || !this._native || !hasDataMediaSection(this._localDescription)) return;
    if (this._nativeCandidateGatheringScheduled) return;
    this._nativeCandidateGatheringScheduled = true;
    setImmediate(() => {
      this._nativeCandidateGatheringScheduled = false;
      if (this._closed || !this._native || !hasDataMediaSection(this._localDescription)) return;
      try {
        this._native.gatherLocalCandidates();
      } catch {
        // A failed bind can throw before native gathering leaves "new".
        if (this._closed || !this._native.localDescription() || this._candidateGatheringFailed)
          return;
        this._candidateGatheringFailed = true;
        this._deferredIceEvents.push(
          { target: "peerconnection", type: "icegatheringstatechange", state: "gathering" },
          { target: "peerconnection", type: "icegatheringstatechange", state: "complete" },
        );
        // A restart uses a second socket. The first one can still connect or carry data.
        if (!this._iceRestarted) {
          this._deferredIceEvents.push(gatheringFailure);
        }
        this._scheduleDeferredIceEventFlush();
      }
    });
  }

  _syncStatesFromNative() {
    if (this._closed) return;
    if (!this._native) return;
    this._syncSignalingStateFromDescriptions();
    this._refreshIceRole();
    this._updateSctpTransport();
  }

  // Native reports the mid of the data section, but another one can carry the bundle.
  _localCandidate(candidate: string, nativeMid?: string | null) {
    const parsed = parseSdpMediaSections(this._localDescription?.sdp);
    const section = dataTransportSection(parsed);
    return new RTCIceCandidate({
      candidate,
      sdpMid: section?.mid ?? nativeMid ?? "0",
      sdpMLineIndex: section ? parsed.mediaSections.indexOf(section) : null,
      usernameFragment: section?.iceUfrag ?? null,
    });
  }

  // Without this, a configuration that only has TURN over TCP or TLS gathers
  // no relay candidates and gives no reason.
  _reportUnsupportedIceServers() {
    for (const { urls } of this._configuration.iceServers) {
      for (const url of urls) {
        const errorText = unsupportedIceServerReason(url);
        if (errorText === null || this._closed) continue;
        // 701 is the WebRTC code for a server that cannot be reached.
        const init = { url, errorCode: 701, errorText };
        this.dispatchEvent(new RTCPeerConnectionIceErrorEvent("icecandidateerror", init));
      }
    }
  }

  _handleNativeEvent(event: NativeEvent | DeferredIceEvent) {
    if (this._closed) {
      try {
        (event as { channel?: NativeDataChannel }).channel?.close?.();
      } catch {
        // Closed peers must ignore late native callbacks; channel close is best-effort.
      }
      return;
    }
    if (this._staleIceEventsUntil.length > 0 && !this._processingDeferredIceEvent) {
      if (event.type === "localcandidate" || event.type === "icegatheringstatechange") return;
      if (event.type === "signalingstatechange" && event.state === this._staleIceEventsUntil[0])
        this._staleIceEventsUntil.shift();
    }
    if (
      !this._processingDeferredIceEvent &&
      (event.type === "localcandidate" || event.type === "icegatheringstatechange")
    ) {
      // A failed start already queued its states without waiting for the native thread.
      if (this._candidateGatheringFailed) return;
    }
    if (this._shouldDeferIceEvent(event)) {
      this._deferredIceEvents.push(event as DeferredIceEvent);
      if (!this._operationsPending) this._scheduleDeferredIceEventFlush();
      return;
    }

    if (event.target === "datachannel") {
      const channel = this._channels.get(event.channelId);
      if (channel) {
        channel._handleNativeEvent(event);
      } else pendingChannelEvents(this, event.channelId)?.push(event);
      return;
    }

    if (this._holdForRemoteClose(event)) return;

    switch (event.type) {
      case "datachannel": {
        const channel = RTCDataChannel._fromNative(this, event.channel, event.channelReadyState);
        channel._createdLocally = false;
        channel._openEventPending = channel.readyState === "open";
        channel._announcementPending = true;
        this._pendingDataChannelEvents.set(
          channel,
          new RTCDataChannelEvent("datachannel", { channel }),
        );
        flushPendingNativeDataChannelEvents(this, channel, event.channelId);
        this._scheduleDataChannelFlush();
        break;
      }
      case "localdescription": {
        // The description was committed synchronously. A later native snapshot
        // can include candidates whose gathering tasks have not run yet.
        break;
      }
      case "localcandidate": {
        const candidate = this._localCandidate(event.candidate.candidate, event.candidate.sdpMid);
        rememberLocalIceCandidate(this, candidate);
        refreshCurrentOrPendingLocalDescription(
          this,
          appendRemoteCandidateToDescription(this._localDescription, candidate),
        );
        registerLocalDescriptionForPairing(this);
        this.dispatchEvent(new RTCPeerConnectionIceEvent("icecandidate", { candidate }));
        break;
      }
      case "icegatheringstatechange":
        if (
          event.state === "complete" &&
          !("endDispatched" in event) &&
          this._localDescription &&
          hasDataMediaSection(this._localDescription)
        ) {
          const candidate = this._localCandidate("");
          refreshCurrentOrPendingLocalDescription(
            this,
            appendRemoteCandidateToDescription(this._localDescription, candidate),
          );
          registerLocalDescriptionForPairing(this);
          // The per-generation marker precedes the global completion task.
          this._deferredIceEvents.unshift({
            type: "icegatheringstatechange",
            state: "complete",
            endDispatched: true,
          });
          this._scheduleDeferredIceEventFlush();
          this.dispatchEvent(new RTCPeerConnectionIceEvent("icecandidate", { candidate }));
          break;
        }
        this._iceGatheringState = event.state;
        this._iceGatheringStateOutdated = false;
        this._dispatchIceGatheringStateChange();
        if (event.state === "gathering") {
          this._reportUnsupportedIceServers();
          if (this._candidateGatheringFailed && !this._closed) {
            const init = {
              url: "",
              errorCode: 701,
              errorText: "Failed to bind a local UDP socket for ICE",
            };
            this.dispatchEvent(new RTCPeerConnectionIceErrorEvent("icecandidateerror", init));
          }
        }
        if (event.state === "complete") {
          this.dispatchEvent(new RTCPeerConnectionIceEvent("icecandidate", { candidate: null }));
          this._scheduleIceCompletion();
        }
        break;
      case "iceconnectionstatechange": {
        let state = this._fromNativeIceConnectionState(event.state);
        this.#pendingIceCompletion = null;
        if (
          state === "completed" &&
          event.localUfrag &&
          event.remoteUfrag &&
          !this._iceGenerationFinished(event.localUfrag, event.remoteUfrag)
        ) {
          this.#pendingIceCompletion = {
            localUfrag: event.localUfrag,
            remoteUfrag: event.remoteUfrag,
          };
          state = "connected";
        }
        const ice = this._iceTransport();
        const stateChanged = state !== this._iceConnectionState;
        if (event.role) this._iceRole = event.role;
        this._iceConnectionState = state;
        if (state === "checking" && this._connectionState === "new")
          this._connectionState = "connecting";
        if (state === "failed") this._connectionState = "failed";
        // DTLS does not notice a silent peer. Only ICE reports the loss and the recovery.
        if (state === "disconnected" && this._connectionState === "connected")
          this._connectionState = "disconnected";
        if (
          (state === "connected" || state === "completed") &&
          this._connectionState === "disconnected"
        )
          this._connectionState = "connected";
        const pairChanged =
          ice?._select(event.pair ?? null, event.localUfrag, event.remoteUfrag) ?? false;
        this._updateSctpTransport();
        ice?._dispatchChanges(pairChanged, stateChanged);
        if (this._closed) return;
        this._dispatchIceConnectionStateChange();
        if (this._closed) return;
        this._dispatchConnectionStateChange();
        this._closeChannelsOnPeerFailure();
        break;
      }
      case "connectionstatechange":
        this._associationFailed = event.state === "failed";
        this._associationEnded = ["disconnected", "failed", "closed"].includes(event.state);
        this._connectionState = this._fromNativeConnectionState(event.state);
        this._updateSctpTransport();
        this._dispatchConnectionStateChange();
        this._closeChannelsOnPeerFailure();
        break;
      case "signalingstatechange":
        if (this._jsOnlyIceRestartOfferPending) {
          this._signalingState = "have-local-offer";
          break;
        }
        if (this._suppressNextNativeSignalingState === event.state) {
          this._suppressNextNativeSignalingState = null;
          break;
        }
        if (event.state !== descriptionSignalingState(this)) break;
        if (
          event.state === this._signalingState &&
          event.state === this._lastDispatchedSignalingState
        ) {
          break;
        }
        this._signalingState = event.state;
        this._dispatchSignalingStateChange();
        break;
    }
  }

  // Native message batches arrive as channel ids plus payloads; consecutive
  // messages for one channel keep the single-channel batch fast path.
  _handleNativeMessages(channelIds: Uint32Array, payloads: Array<string | ArrayBuffer>) {
    const count = payloads.length;
    let start = 0;
    while (start < count && !this._closed) {
      const channelId = channelIds[start];
      let end = start + 1;
      while (end < count && channelIds[end] === channelId) end += 1;
      const events = new Array(end - start);
      for (let index = start; index < end; index += 1) {
        const data = payloads[index];
        events[index - start] = {
          target: "datachannel",
          type: "message",
          channelId,
          binary: typeof data !== "string",
          data,
        };
      }
      if (events.length === 1) this._handleNativeEvent(events[0]);
      else this._handleNativeEventBatch(events);
      start = end;
    }
  }

  _handleNativeEventBatch(events: NativeEvent[]) {
    if (!events.length) return;
    const first = events[0];
    if (
      this._closed ||
      first?.target !== "datachannel" ||
      first.type !== "message" ||
      first.channelId == null
    ) {
      for (const event of events) this._handleNativeEvent(event);
      return;
    }

    const channelId = first.channelId;
    for (let index = 1; index < events.length; index += 1) {
      const event = events[index];
      if (
        event?.target !== "datachannel" ||
        event.type !== "message" ||
        event.channelId !== channelId
      ) {
        for (const item of events) this._handleNativeEvent(item);
        return;
      }
    }

    const messages = events as Array<Extract<NativeDataChannelEvent, { type: "message" }>>;
    const channel = this._channels.get(channelId);
    if (channel) {
      if (channel._announcementPending || channel._nativeEventDrainActive) {
        channel._holdNativeEvents(messages);
        return;
      }
      if (channel._dispatchNativeMessageBatch(messages)) return;
      channel._queueMessageEvents(messages);
      return;
    }

    const pending = pendingChannelEvents(this, channelId);
    if (!pending) return;
    for (const event of messages) pending.push(event);
  }

  _registerDataChannelId(channel: RTCDataChannel, id = channel._effectiveId()) {
    return registerDataChannelId(this, channel, id);
  }

  _unregisterDataChannelId(channel: RTCDataChannel) {
    return unregisterDataChannelId(this, channel);
  }

  _closeChannelsOnPeerFailure() {
    if (this._closed || (!this._associationFailed && !this._remoteTransportClosed)) return;
    for (const channel of this._channels.values()) {
      // Transport callbacks can overtake messages still queued for JS delivery.
      channel._queueNativeCloseEvent(true);
    }
  }

  // A remote close ends the channels first, as in browsers. Applications can
  // then tell it from a failure, which only reaches them as a state change.
  _holdForRemoteClose(event: NativePeerEvent | DeferredIceEvent) {
    if (event.type !== "connectionstatechange" && event.type !== "iceconnectionstatechange")
      return false;
    if (event.state === "closed" && !this._associationFailed) {
      this._remoteTransportClosed = true;
      this._closeChannelsOnPeerFailure();
    }
    if (!this._remoteTransportClosed) return false;
    if (!this._remoteCloseEvents.length && !this._hasChannelsClosingRemotely()) return false;
    this._remoteCloseEvents.push(event);
    return true;
  }

  _hasChannelsClosingRemotely() {
    for (const channel of this._channels.values()) {
      if (channel._peerFailureClosePending) return true;
    }
    return false;
  }

  _releaseRemoteCloseEvents() {
    if (!this._remoteCloseEvents.length || this._hasChannelsClosingRemotely()) return;
    setImmediate(() => {
      for (const event of this._remoteCloseEvents.splice(0)) this._handleNativeEvent(event);
    });
  }

  // https://w3c.github.io/webrtc-pc/#dfn-update-the-negotiation-needed-flag
  _updateNegotiationNeeded() {
    if (this._closed) return;
    if (this._operationsPending > 0) {
      this._negotiationNeededOnIdle = true;
      return;
    }
    setTimeout(() => {
      if (this._closed) return;
      if (this._operationsPending > 0) {
        this._negotiationNeededOnIdle = true;
        return;
      }
      // The flag is checked again when the peer returns to "stable".
      if (this._signalingState !== "stable") return;
      if (!this._isNegotiationNeeded()) {
        this._negotiationNeeded = false;
        return;
      }
      if (this._negotiationNeeded) return;
      this._negotiationNeeded = true;
      this.dispatchEvent(makeEvent("negotiationneeded"));
    }, 0);
  }

  _isNegotiationNeeded() {
    if (this._restartIceRequested) return true;
    return this._localDataChannelCount > 0 && !this._isDataNegotiated();
  }

  _recheckNegotiationNeededWhenStable() {
    if (this._signalingState !== "stable") return;
    this._restartIceOffered = false;
    this._negotiationNeeded = false;
    this._updateNegotiationNeeded();
  }

  _eventListenerAdded(type: string) {
    if (type === "datachannel") {
      this._scheduleDataChannelFlush();
    }
  }

  _scheduleDataChannelFlush() {
    if (this._dataChannelFlushScheduled || !this._pendingDataChannelEvents.size) return;
    this._dataChannelFlushScheduled = true;
    setImmediate(() => {
      this._dataChannelFlushScheduled = false;
      if (this._closed) return;
      if (!this._hasEventConsumer("datachannel")) {
        // The listener was removed before it could run.
        for (const channel of this._closedBeforeListener) this._holdUnclaimedDataChannel(channel);
        this._closedBeforeListener.clear();
        this._receiveWindow.makeRoom();
        return;
      }
      if (this._hasPendingDeferredIceEvents()) {
        // An announced channel is open, so the states that led here come first.
        this._afterDeferredIceEventsFlushed(() => this._scheduleDataChannelFlush());
        return;
      }
      const events = [...this._pendingDataChannelEvents.values()];
      this._pendingDataChannelEvents.clear();
      this._closedUnclaimedChannels.clear();
      this._closedBeforeListener.clear();
      for (const event of events) {
        if (this._closed) return;
        event.channel._gateMessageEventsUntilConsumer();
        this.dispatchEvent(event);
        event.channel._announcementPending = false;
        event.channel._announceOpenAfterDataChannelEvent();
        event.channel._gateMessageEventsAfterAnnouncement();
        event.channel._gateMessageEventsUntilConsumer();
        event.channel._flushQueuedNativeEventsAfterAnnouncement();
      }
      if (this._pendingDataChannelEvents.size) this._scheduleDataChannelFlush();
    });
  }
}

// ondatachannel has its own accessor.
defineEventHandlers(
  RTCPeerConnection,
  peerEvents.filter((type) => type !== "datachannel"),
);
