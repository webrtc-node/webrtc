import {
  dispatchNativeMessageBatch,
  flushQueuedMessageEvents,
  gateMessageEventsAfterAnnouncement,
  gateMessageEventsUntilConsumer,
  queueCountedMessageEvents,
  queueMessageEvent,
  queueMessageEvents,
  releaseMessageConsumerGate,
  scheduleMessageEventFlush,
} from "./channel/delivery";
import {
  announceOpenAfterDataChannelEvent,
  canAnnounceOpen,
  closeChannel,
  dispatchOpenEvent,
  finishRemoteClose,
  handleClose,
  handlePeerConnectionFailure,
  queueNativeCloseEvent,
  repairMissedOpenEvent,
} from "./channel/lifecycle";
import {
  type DeferredSend,
  hasPendingSends,
  increaseBufferedAmount,
  nativeReadyForSend,
  scheduleBufferedAmountDecrease,
  sendData,
  sendNativeBinary,
} from "./channel/send";
import { DEFAULT_SCTP_MAX_MESSAGE_SIZE } from "./constants";
import { kInternalConstruct, RTCError } from "./errors";
import { defineEventHandlers, RTCErrorEvent, SimpleEventTarget } from "./events";
import type { NativeDataChannel, NativeDataChannelEvent } from "./native/binding";
import type { RTCPeerConnection } from "./peer-connection";
import { enforceRange, toDictionary, toUnsignedLong, toUSVString } from "./webidl";

export type RTCDataChannelState = "connecting" | "open" | "closing" | "closed";
export type BinaryType = "arraybuffer" | "blob";
export type EventHandler = ((event: unknown) => unknown) | null;
export interface MessagePayload {
  binary: boolean;
  data: string | ArrayBuffer;
  // Set once a same-process delivery has been counted against the sender.
  _pairedDeliveryReceived?: boolean;
}

export type ChannelEvent = NativeDataChannelEvent;

export interface NormalizedDataChannelInit {
  ordered: boolean;
  maxPacketLifeTime?: number;
  maxRetransmits?: number;
  protocol: string;
  negotiated: boolean;
  id?: number;
}

// The channel options a backend reports back to RTCDataChannel.
export interface DataChannelBackendOptions {
  ordered: boolean;
  protocol: string;
  negotiated: boolean;
  maxPacketLifeTime?: number | null;
  maxRetransmits?: number | null;
  id: number | null;
}

export let nextUnsupportedDataChannelBindingId = -1;

export class UnsupportedNativeDataChannel implements NativeDataChannel {
  bindingId: number;
  label: string;
  ordered: boolean;
  protocol: string;
  negotiated: boolean;
  maxPacketLifeTime: number | null;
  maxRetransmits: number | null;
  id: number | null;
  bufferedAmount: number;
  maxMessageSize: number;
  isOpen: boolean;
  isClosed: boolean;

  constructor(label: string, options: DataChannelBackendOptions) {
    this.bindingId = nextUnsupportedDataChannelBindingId--;
    this.label = label;
    this.ordered = options.ordered;
    this.protocol = options.protocol;
    this.negotiated = options.negotiated;
    this.maxPacketLifeTime = options.maxPacketLifeTime ?? null;
    this.maxRetransmits = options.maxRetransmits ?? null;
    this.id = options.id;
    this.bufferedAmount = 0;
    this.maxMessageSize = DEFAULT_SCTP_MAX_MESSAGE_SIZE;
    this.isOpen = false;
    this.isClosed = false;
  }

  close(): void {
    this.isClosed = true;
  }

  setBufferedAmountLowThreshold(): void {}

  sendString(): boolean {
    throw new Error("RTCDataChannel stream id exceeds libdatachannel's native stream limit");
  }

  sendBinary(): boolean {
    throw new Error("RTCDataChannel stream id exceeds libdatachannel's native stream limit");
  }
}

export class RTCDataChannel extends SimpleEventTarget {
  _pc: RTCPeerConnection;
  _native: NativeDataChannel;
  private _state: RTCDataChannelState;

  get _readyState() {
    return this._state;
  }

  set _readyState(state: RTCDataChannelState) {
    if (state === "open" && this._state !== "open") this._pc._dataChannelsOpened++;
    if (state !== "open" && this._state === "open") this._pc._dataChannelsClosed++;
    this._state = state;
    this._refreshEventInterest?.();
  }
  _binaryType: BinaryType;
  _bufferedAmount: number;
  _messagesSent = 0;
  _bytesSent = 0;
  _messagesReceived = 0;
  _bytesReceived = 0;
  _bufferedAmountLowThreshold: number;
  _pendingBufferedAmountDecrease: number;
  _emptySendPending = false;
  _bufferedAmountDecreaseScheduled: boolean;
  _bufferedAmountDrainTimer?: ReturnType<typeof setTimeout>;
  _pairedDeliveryWaiting = false;
  _sendTail: Promise<unknown>;
  _deferredSends?: (DeferredSend | undefined)[];
  _cancelBlobRead?: () => void;
  _sendsAbandoned = false;
  _pendingSendCount: number;
  _deferredSendCost = 0;
  _nativeCloseScheduled: boolean;
  _openEventPending: boolean;
  _openEventDispatched: boolean;
  _announcementPending: boolean;
  _nativeEventDrainActive: boolean;
  _queuedNativeEvents: ChannelEvent[];
  // Delivered messages leave an empty place before _queuedMessageEventIndex.
  _queuedMessageEvents: Array<MessagePayload | undefined>;
  _queuedMessageEventIndex: number;
  _queuedMessageCost = 0;
  _messageEventFlushScheduled: boolean;
  _messageEventGateActive: boolean;
  _messageConsumerGateActive: boolean;
  _messageConsumerGateTimer: ReturnType<typeof setTimeout> | null;
  _messageEventListenerCount: number;
  _pendingPairedDeliveryBytes: number;
  _pairedDeliveryHold?: ReturnType<typeof setTimeout>;
  _nativeCloseEventQueued: boolean;
  _peerFailureClosePending: boolean;
  _dataRejected = false;
  _openEventDeferredForIce: boolean;
  _openEventDeferredForDataChannel: boolean;
  _openEventDataChannelDeferralExpired: boolean;
  _registeredDataChannelId: number | null;
  _assignedId: number | null;
  _pairedChannel: RTCDataChannel | null;
  _createdLocally: boolean;
  // Backing field for the onmessage accessor, which must stay an accessor.
  _onmessage: EventHandler;
  declare onopen: EventHandler;
  declare onclose: EventHandler;
  declare onerror: EventHandler;
  declare onclosing: EventHandler;
  declare onbufferedamountlow: EventHandler;

  static _fromNative(
    peerConnection: RTCPeerConnection,
    nativeChannel: NativeDataChannel,
    initialReadyState: RTCDataChannelState | undefined = undefined,
    assignedId: number | null = null,
  ): RTCDataChannel {
    const channel = new RTCDataChannel(
      kInternalConstruct,
      peerConnection,
      nativeChannel,
      initialReadyState,
      assignedId,
    );
    peerConnection._channels.set(channel._native.bindingId, channel);
    peerConnection._registerDataChannelId(channel);
    if (channel._registeredDataChannelId == null && channel._effectiveId() == null) {
      peerConnection._dataChannelIdRefreshNeeded = true;
    }
    return channel;
  }

  private constructor(
    token: typeof kInternalConstruct | undefined = undefined,
    peerConnection: RTCPeerConnection,
    nativeChannel: NativeDataChannel,
    initialReadyState: RTCDataChannelState | undefined = undefined,
    assignedId: number | null = null,
  ) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    super();
    this._pc = peerConnection;
    this._native = nativeChannel;
    this._state =
      initialReadyState ||
      (nativeChannel.isOpen ? "open" : nativeChannel.isClosed ? "closed" : "connecting");
    if (this._state === "open") peerConnection._dataChannelsOpened++;
    this._binaryType = "arraybuffer";
    this._bufferedAmount = 0;
    this._bufferedAmountLowThreshold = 0;
    this._pendingBufferedAmountDecrease = 0;
    this._bufferedAmountDecreaseScheduled = false;
    this._sendTail = Promise.resolve();
    this._pendingSendCount = 0;
    this._nativeCloseScheduled = false;
    this._openEventPending = false;
    this._openEventDispatched = false;
    this._announcementPending = false;
    this._nativeEventDrainActive = false;
    this._queuedNativeEvents = [];
    this._queuedMessageEvents = [];
    this._queuedMessageEventIndex = 0;
    this._messageEventFlushScheduled = false;
    this._messageEventGateActive = false;
    this._messageConsumerGateActive = false;
    this._messageConsumerGateTimer = null;
    this._messageEventListenerCount = 0;
    this._pendingPairedDeliveryBytes = 0;
    this._nativeCloseEventQueued = false;
    this._peerFailureClosePending = false;
    this._openEventDeferredForIce = false;
    this._openEventDeferredForDataChannel = false;
    this._openEventDataChannelDeferralExpired = false;
    this._registeredDataChannelId = null;
    this._assignedId = assignedId;
    this._pairedChannel = null;
    this._createdLocally = false;
    this._onmessage = null;
    this._watchEventHandlers(() => {
      const state = this._readyState;
      const observable =
        this._hasPendingSends() ||
        this._hasEventConsumer("error") ||
        this._hasEventConsumer("close") ||
        (state === "connecting" && this._hasEventConsumer("open")) ||
        (state !== "closing" &&
          (this._hasEventConsumer("message") || this._hasEventConsumer("closing")));
      this._pc._nativeEvents.retain(this, !this._pc._closed && state !== "closed" && observable);
    });
  }

  get label() {
    return this._native.label;
  }

  get ordered() {
    return this._native.ordered;
  }

  get maxPacketLifeTime() {
    return this._native.maxPacketLifeTime;
  }

  get maxRetransmits() {
    return this._native.maxRetransmits;
  }

  get protocol() {
    return this._native.protocol;
  }

  get negotiated() {
    return this._native.negotiated;
  }

  get id() {
    const nativeId = this._native.id;
    if (nativeId != null) this._assignedId = nativeId;
    const id = nativeId ?? this._assignedId;
    this._pc._registerDataChannelId(this, id);
    return id;
  }

  get readyState() {
    return this._readyState;
  }

  get bufferedAmount() {
    return this._bufferedAmount;
  }

  get bufferedAmountLowThreshold() {
    return this._bufferedAmountLowThreshold;
  }

  set bufferedAmountLowThreshold(value) {
    const threshold = toUnsignedLong(value);
    this._bufferedAmountLowThreshold = threshold;
    this._native.setBufferedAmountLowThreshold(threshold);
  }

  get binaryType() {
    return this._binaryType;
  }

  set binaryType(value) {
    if (value === "arraybuffer" || value === "blob") this._binaryType = value;
  }

  get onmessage(): EventHandler {
    return this._onmessage;
  }

  set onmessage(callback: unknown) {
    const handler =
      typeof callback === "function" ? (callback as (event: unknown) => unknown) : null;
    this._orderEventHandler("onmessage", this._onmessage, handler);
    this._onmessage = handler;
    this._refreshEventInterest?.();
    if (this._onmessage) releaseMessageConsumerGate(this);
  }

  send(data: unknown): void {
    sendData(this, data);
  }

  close() {
    return closeChannel(this);
  }

  _increaseBufferedAmount(size: number): void {
    increaseBufferedAmount(this, size);
  }

  _scheduleBufferedAmountDecrease(waitForNativeDrain = false) {
    return scheduleBufferedAmountDecrease(this, waitForNativeDrain);
  }

  _resumePairedDelivery() {
    if (!this._pairedDeliveryWaiting) return;
    this._pairedDeliveryWaiting = false;
    this._pairedChannel?._scheduleMessageEventFlush();
  }

  _hasPendingSends() {
    return hasPendingSends(this);
  }

  _effectiveId() {
    return this._native.id ?? this._assignedId;
  }

  _assignId(id: number | null): void {
    if (this._native.id != null || this._assignedId != null) return;
    this._assignedId = id;
    this._pc._registerDataChannelId(this, id);
  }

  _nativeReadyForSend() {
    return nativeReadyForSend(this);
  }

  _sendNativeBinary(data: unknown): boolean {
    return sendNativeBinary(this, data);
  }

  _handleNativeEvent(event: ChannelEvent, fromQueue = false): void {
    // An early open must not overtake the association's creation-failure task.
    if (event.type === "open" && !canAnnounceOpen(this)) return;
    if (!fromQueue && (this._announcementPending || this._nativeEventDrainActive)) {
      if (event.type === "open") {
        this._readyState = "open";
        this._openEventPending = true;
      } else {
        this._holdNativeEvents([event]);
      }
      return;
    }
    if (event.type === "open" && !fromQueue && this._pc._hasPendingDeferredIceEvents()) {
      // The ICE and connection states that led here still wait behind a signaling
      // operation. Hold this channel's events so it cannot open before them.
      this._nativeEventDrainActive = true;
      this._queuedNativeEvents.push(event);
      this._pc._afterDeferredIceEventsFlushed(() => this._drainQueuedNativeEvents());
      return;
    }

    switch (event.type) {
      case "open":
        if (this._openEventPending) {
          this._readyState = "open";
          this._pc._registerDataChannelId(this);
          break;
        }
        if (this._readyState === "connecting" || this._readyState === "open") {
          this._readyState = "open";
          this._pc._registerDataChannelId(this);
          dispatchOpenEvent(this);
        }
        break;
      case "message":
        this._queueMessageEvent(event);
        break;
      case "bufferedamountlow":
      case "senddrain":
        // The JS facade owns W3C bufferedAmount and its event; native drain
        // notifications only prompt it to re-read native progress.
        this._scheduleBufferedAmountDecrease();
        break;
      case "error":
        this.dispatchEvent(
          new RTCErrorEvent("error", {
            error: new RTCError({ errorDetail: "data-channel-failure" }, event.error || ""),
          }),
        );
        break;
      case "close":
        this._queueNativeCloseEvent();
        break;
    }
  }

  _queueNativeCloseEvent(peerFailure = false) {
    return queueNativeCloseEvent(this, peerFailure);
  }

  _finishRemoteClose() {
    return finishRemoteClose(this);
  }

  _handlePeerConnectionFailure() {
    return handlePeerConnectionFailure(this);
  }

  _handleClose() {
    return handleClose(this);
  }

  _announceOpenAfterDataChannelEvent() {
    return announceOpenAfterDataChannelEvent(this);
  }

  _repairMissedOpenEvent() {
    return repairMissedOpenEvent(this);
  }

  // Keeps events until the datachannel event has been dispatched. No listener may
  // ever ask for it, so the messages count towards the receive window.
  _holdNativeEvents(events: ChannelEvent[]) {
    const messages: MessagePayload[] = [];
    for (const event of events) {
      this._queuedNativeEvents.push(event);
      if (event.type === "message") messages.push(event);
    }
    this._pc._receiveWindow.add(this, messages);
    if (this._announcementPending && events.some(({ type }) => type === "close")) {
      this._pc._handleCloseBeforeAnnouncement(this);
    }
  }

  _flushQueuedNativeEventsAfterAnnouncement() {
    if (this._queuedNativeEvents.length) this._drainQueuedNativeEvents();
  }

  _drainQueuedNativeEvents() {
    this._nativeEventDrainActive = true;
    const dispatchNext = () => {
      const queue = this._queuedNativeEvents;
      let messageCount = 0;
      while (queue[messageCount]?.type === "message") messageCount++;
      if (messageCount > 0) {
        // Hand over the whole run. The message queue still delivers one per task.
        queueCountedMessageEvents(this, queue.splice(0, messageCount) as MessagePayload[]);
      } else {
        const event = queue.shift();
        if (event) this._handleNativeEvent(event, true);
      }
      if (queue.length) setImmediate(dispatchNext);
      else this._nativeEventDrainActive = false;
    };
    setImmediate(dispatchNext);
  }

  _queueMessageEvent(event: MessagePayload): void {
    queueMessageEvent(this, event);
  }

  _queueMessageEvents(events: MessagePayload[]): void {
    queueMessageEvents(this, events);
  }

  _scheduleMessageEventFlush() {
    return scheduleMessageEventFlush(this);
  }

  _flushQueuedMessageEvents() {
    return flushQueuedMessageEvents(this);
  }

  _dispatchNativeMessageBatch(events: MessagePayload[]): boolean {
    return dispatchNativeMessageBatch(this, events);
  }

  _gateMessageEventsAfterAnnouncement() {
    return gateMessageEventsAfterAnnouncement(this);
  }

  _gateMessageEventsUntilConsumer() {
    return gateMessageEventsUntilConsumer(this);
  }

  _eventListenerAdded(type: string): void {
    if (type !== "message") return;
    this._messageEventListenerCount += 1;
    releaseMessageConsumerGate(this);
  }

  _eventListenerRemoved(type: string): void {
    if (type === "message" && this._messageEventListenerCount > 0) {
      this._messageEventListenerCount -= 1;
    }
  }
}

function optionalUnsignedShort(value: unknown, name: string): number | undefined {
  return value === undefined ? undefined : enforceRange(value, name);
}

export function normalizeDataChannelInit(init: unknown): NormalizedDataChannelInit {
  const input = toDictionary(init, "RTCDataChannelInit");
  // WebIDL gets and converts each member before looking up the next one.
  const id = optionalUnsignedShort(input.id, "id");
  const maxPacketLifeTime = optionalUnsignedShort(input.maxPacketLifeTime, "maxPacketLifeTime");
  const maxRetransmits = optionalUnsignedShort(input.maxRetransmits, "maxRetransmits");
  const negotiated = Boolean(input.negotiated);
  const ordered = input.ordered;
  const protocol = input.protocol;
  return {
    id: negotiated ? id : undefined,
    maxPacketLifeTime,
    maxRetransmits,
    negotiated,
    ordered: ordered === undefined || Boolean(ordered),
    protocol: protocol === undefined ? "" : toUSVString(protocol),
  };
}

// onmessage has its own accessor.
defineEventHandlers(RTCDataChannel, ["open", "closing", "error", "close", "bufferedamountlow"]);
