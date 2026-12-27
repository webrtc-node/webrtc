import {
  BUFFERED_AMOUNT_NATIVE_DRAIN_POLL_INTERVAL_MS,
  CLOSE_FLUSH_DELAY_MS,
  CLOSE_FLUSH_POLL_INTERVAL_MS,
  DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS,
  DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS,
  PAIRED_DELIVERY_HOLD_TIMEOUT_MS,
} from "../constants";
import type { RTCDataChannel } from "../data-channel";
import { makeDOMException, mapNativeError, RTCError } from "../errors";
import { makeEvent, RTCErrorEvent } from "../events";
import { delay } from "../timing";
import { byteLength, toUint8Array } from "../webidl";

// Match native ChannelBacklog admission, including a charge for empty messages.
const SEND_MESSAGE_OVERHEAD = 64;
const FALLBACK_SEND_CAPACITY = 64 * 1024 * 1024;

export function sendData(channel: RTCDataChannel, data: unknown): void {
  if (channel._readyState === "connecting") {
    throw makeDOMException("RTCDataChannel is not open", "InvalidStateError");
  }
  if (channel._readyState === "closing" || channel._readyState === "closed") {
    throw makeDOMException("RTCDataChannel is closing or closed", "InvalidStateError");
  }

  if (typeof data === "string") {
    const payload = data;
    const size = byteLength(payload);
    assertWithinMaxMessageSize(channel, size);
    if (discardAfterPeerFailure(channel, size)) return;
    if (
      channel._hasPendingSends() ||
      !channel._nativeReadyForSend() ||
      !sendNativeString(channel, payload)
    ) {
      enqueueSend(channel, payload, size);
    } else {
      channel._increaseBufferedAmount(size);
    }
    return;
  }

  if (typeof Blob !== "undefined" && data instanceof Blob) {
    const size = data.size;
    assertWithinMaxMessageSize(channel, size);
    if (discardAfterPeerFailure(channel, size)) return;
    enqueueSend(channel, data, size);
    return;
  }

  const view = toUint8Array(data);
  const size = view.byteLength;
  assertWithinMaxMessageSize(channel, size);
  if (discardAfterPeerFailure(channel, size)) return;
  if (
    channel._hasPendingSends() ||
    !channel._nativeReadyForSend() ||
    !channel._sendNativeBinary(view)
  ) {
    enqueueSend(channel, view, size);
  } else {
    channel._increaseBufferedAmount(size);
  }
}

// The channel stays open until the messages received before the failure are
// delivered. Nothing can be sent any more, so the bytes stay counted, as they
// do for data that is still queued when a channel closes.
function discardAfterPeerFailure(channel: RTCDataChannel, size: number): boolean {
  if (!channel._peerFailureClosePending && !channel._dataRejected) return false;
  channel._bufferedAmount += size;
  return true;
}

export function increaseBufferedAmount(channel: RTCDataChannel, size: number): void {
  channel._bufferedAmount += size;
  queueBufferedAmountDecrease(channel, size);
}

// Native accepted the message. Failed and canceled sends are not part of the statistics.
function countSent(channel: RTCDataChannel, size: number): void {
  channel._messagesSent++;
  channel._bytesSent += size;
}

function queueBufferedAmountDecrease(channel: RTCDataChannel, size: number): void {
  if (!size) channel._emptySendPending = true;
  channel._pendingBufferedAmountDecrease += size;
  channel._scheduleBufferedAmountDecrease();
}

export function scheduleBufferedAmountDecrease(
  channel: RTCDataChannel,
  waitForNativeDrain = false,
) {
  if (channel._bufferedAmountDecreaseScheduled) return;
  const run = () => {
    channel._bufferedAmountDrainTimer = undefined;
    channel._bufferedAmountDecreaseScheduled = false;
    flushBufferedAmountDecrease(channel);
    // A new send belongs to a later burst and must not hold an old receipt.
    if (!channel._pendingBufferedAmountDecrease || channel._pendingPairedDeliveryBytes) {
      channel._resumePairedDelivery();
    }
    holdForPairedDelivery(channel);
  };
  if (waitForNativeDrain) {
    channel._bufferedAmountDrainTimer ??= setTimeout(
      run,
      BUFFERED_AMOUNT_NATIVE_DRAIN_POLL_INTERVAL_MS,
    );
    return;
  }
  // A send or drain notification takes priority over the fallback poll.
  clearTimeout(channel._bufferedAmountDrainTimer);
  channel._bufferedAmountDrainTimer = undefined;
  channel._bufferedAmountDecreaseScheduled = true;
  setImmediate(run);
}

// SCTP can acknowledge the last bytes before the receiving peer in this process
// has dispatched them. Hold the event loop for that delivery, within a bound.
function holdForPairedDelivery(channel: RTCDataChannel) {
  if (
    channel._pairedDeliveryHold ||
    channel._pendingBufferedAmountDecrease ||
    !channel._pendingPairedDeliveryBytes ||
    !channel._pairedChannel
  ) {
    return;
  }
  channel._pairedDeliveryHold = setTimeout(() => {
    channel._pairedDeliveryHold = undefined;
  }, PAIRED_DELIVERY_HOLD_TIMEOUT_MS);
}

export function releasePairedDeliveryHold(channel: RTCDataChannel) {
  if (!channel._pairedDeliveryHold) return;
  clearTimeout(channel._pairedDeliveryHold);
  channel._pairedDeliveryHold = undefined;
}

// Bytes handed to native stay counted until native reports them drained.
// Only a scheduled check can release them, after the current task.
function flushBufferedAmountDecrease(channel: RTCDataChannel) {
  if (!channel._pendingBufferedAmountDecrease && !channel._emptySendPending) return;
  const nativeBufferedAmount =
    channel._readyState === "closed" ? 0 : Number(channel._native?.bufferedAmount || 0);
  const drained = Math.max(0, channel._pendingBufferedAmountDecrease - nativeBufferedAmount);
  if (drained > 0) {
    channel._pendingBufferedAmountDecrease -= drained;
    decreaseBufferedAmount(channel, drained);
  }
  // A scheduled poll keeps the channel and its peer alive through handoff,
  // including queued empty messages that contribute no buffered bytes.
  if (
    channel._emptySendPending &&
    (channel._readyState === "closed" || !channel._native.hasPendingSends)
  ) {
    channel._emptySendPending = false;
  }
  if (channel._pendingBufferedAmountDecrease > 0 || channel._emptySendPending) {
    channel._scheduleBufferedAmountDecrease(true);
  }
}

export function hasPendingSends(channel: RTCDataChannel) {
  return channel._pendingSendCount > 0;
}

function assertWithinMaxMessageSize(channel: RTCDataChannel, size: number): void {
  const maxMessageSize = channel._pc._sctpTransport?._maxMessageSize;
  if (
    maxMessageSize != null &&
    maxMessageSize !== Number.POSITIVE_INFINITY &&
    size > maxMessageSize
  ) {
    throw new TypeError("RTCDataChannel message exceeds RTCSctpTransport.maxMessageSize");
  }
}

async function readBlob(channel: RTCDataChannel, blob: Blob) {
  try {
    return await new Promise<ArrayBuffer | undefined>((resolve, reject) => {
      channel._cancelBlobRead = () => resolve(undefined);
      blob.arrayBuffer().then(resolve, reject);
    });
  } finally {
    channel._cancelBlobRead = undefined;
  }
}

export interface DeferredSend {
  payload: string | Uint8Array | Blob;
  size: number;
}

const emptyBinary: DeferredSend = { payload: new Uint8Array(0), size: 0 };
const emptyText: DeferredSend = { payload: "", size: 0 };
const SEND_BATCH_SIZE = 256;

function snapshot(data: DeferredSend["payload"], size: number): DeferredSend {
  if (data instanceof Uint8Array)
    return size ? { payload: new Uint8Array(data), size } : emptyBinary;
  if (data === "") return emptyText;
  return { payload: data, size };
}

function enqueueSend(
  channel: RTCDataChannel,
  data: string | Uint8Array | Blob,
  size: number,
): void {
  const cost = size + SEND_MESSAGE_OVERHEAD;
  const available = channel._native.availableSendBytes ?? FALLBACK_SEND_CAPACITY;
  if (!Number.isSafeInteger(size) || size < 0 || cost > available - channel._deferredSendCost) {
    throw makeDOMException("Native send queue is full", "OperationError");
  }
  // Take the caller's snapshot only after admission. Native can only drain
  // while this channel's sends are serialized behind the current operation.
  const entry = snapshot(data, size);
  const queue = (channel._deferredSends ??= []);
  queue.push(entry);
  channel._deferredSendCost += cost;
  channel._pendingSendCount += 1;
  channel._bufferedAmount += size;
  if (channel._pendingSendCount > 1) return;
  channel._sendTail = Promise.resolve().then(() => drainSends(channel, queue));
  channel._refreshEventInterest?.();
}

// A single drain owns the queue, including sends added by an error listener.
async function drainSends(channel: RTCDataChannel, queue: (DeferredSend | undefined)[]) {
  let head = 0;
  while (head < queue.length && !sendCancelled(channel)) {
    const entry = queue[head];
    queue[head++] = undefined;
    if (!entry) continue;
    const { payload, size } = entry;
    try {
      await sendDeferred(channel, payload, size);
    } catch (error) {
      if (sendCancelled(channel)) break;
      channel.dispatchEvent(
        new RTCErrorEvent("error", {
          error: new RTCError(
            { errorDetail: "data-channel-failure" },
            (error as Error | undefined)?.message || String(error),
          ),
        }),
      );
    } finally {
      channel._pendingSendCount -= 1;
      if (channel._readyState !== "closed") queueBufferedAmountDecrease(channel, size);
    }
    if (head % SEND_BATCH_SIZE === 0 && head < queue.length && !sendCancelled(channel)) {
      // Compact only when at least half is spent, even under continuous writes.
      if (head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  // A canceled queue needs no per-entry promise callbacks.
  if (channel._pendingSendCount && channel._readyState !== "closed") {
    queueBufferedAmountDecrease(
      channel,
      channel._deferredSendCost - channel._pendingSendCount * SEND_MESSAGE_OVERHEAD,
    );
  }
  channel._deferredSends = undefined;
  channel._pendingSendCount = 0;
  channel._deferredSendCost = 0;
  if (channel._readyState !== "closed") channel._refreshEventInterest?.();
}

export function nativeReadyForSend(channel: RTCDataChannel) {
  return Boolean(channel._native?.isOpen);
}

async function waitForNativeSendReady(channel: RTCDataChannel) {
  if (channel._nativeReadyForSend()) return;
  const deadline = Date.now() + DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS;
  while (!channel._nativeReadyForSend() && !sendCancelled(channel) && Date.now() < deadline) {
    await delay(DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS);
  }
  if (!channel._nativeReadyForSend() && !sendCancelled(channel)) {
    throw makeDOMException("RTCDataChannel is not open", "InvalidStateError");
  }
}

function sendCancelled(channel: RTCDataChannel) {
  return channel._readyState === "closed" || channel._sendsAbandoned;
}

// Ends the sends that a closing channel still waits for, such as an unfinished Blob read.
export function abandonPendingSends(channel: RTCDataChannel) {
  channel._sendsAbandoned = true;
  channel._cancelBlobRead?.();
}

async function sendDeferred(
  channel: RTCDataChannel,
  payload: string | Uint8Array | Blob,
  size: number,
): Promise<void> {
  try {
    if (sendCancelled(channel)) return;
    await waitForNativeSendReady(channel);
    if (sendCancelled(channel)) return;
    let message: string | Uint8Array;
    if (typeof payload === "string" || payload instanceof Uint8Array) {
      message = payload;
    } else {
      const buffer = await readBlob(channel, payload);
      if (!buffer) return;
      message = new Uint8Array(buffer);
      if (message.byteLength !== size) throw new Error("Blob size changed during read");
    }
    const deadline = Date.now() + DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (sendCancelled(channel)) return;
      const sent =
        typeof message === "string"
          ? sendNativeString(channel, message)
          : channel._sendNativeBinary(message);
      if (sent) return;
      await delay(DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS);
      await waitForNativeSendReady(channel);
    }
    throw makeDOMException("RTCDataChannel send was not accepted", "OperationError");
  } finally {
    // At handoff native owns the charge. Failure and cancellation also
    // release it here, before any listener or subsequent send can run.
    channel._deferredSendCost -= size + SEND_MESSAGE_OVERHEAD;
  }
}

// The remote peer can close the channel before its closing events reach
// JavaScript. Such a send is not handed over, and the close drops it.
function sendNativeString(channel: RTCDataChannel, data: string): boolean {
  try {
    let sent = channel._native.sendString(data);
    if (sent !== false) {
      sent = true;
    } else {
      sent = Boolean(channel._native?.isOpen);
    }
    if (sent) {
      const size = byteLength(data);
      countSent(channel, size);
      if (channel._pairedChannel) channel._pendingPairedDeliveryBytes += size;
    }
    return sent;
  } catch (error) {
    if (channel._native.isClosed) return false;
    throw mapNativeError(error, "OperationError");
  }
}

export function sendNativeBinary(channel: RTCDataChannel, data: unknown): boolean {
  try {
    const view = data instanceof Uint8Array ? data : toUint8Array(data);
    let sent = channel._native.sendBinary(view);
    if (sent !== false) {
      sent = true;
    } else {
      sent = Boolean(channel._native?.isOpen);
    }
    if (sent) {
      countSent(channel, view.byteLength);
      if (channel._pairedChannel) channel._pendingPairedDeliveryBytes += view.byteLength;
    }
    return sent;
  } catch (error) {
    if (channel._native.isClosed) return false;
    throw mapNativeError(error, "OperationError");
  }
}

function decreaseBufferedAmount(channel: RTCDataChannel, size: number): boolean {
  if (channel._readyState === "closed") return false;
  const previous = channel._bufferedAmount;
  channel._bufferedAmount = Math.max(0, channel._bufferedAmount - size);
  if (
    previous > channel._bufferedAmountLowThreshold &&
    channel._bufferedAmount <= channel._bufferedAmountLowThreshold
  ) {
    const hasConsumer = channel._hasEventConsumer("bufferedamountlow");
    channel.dispatchEvent(makeEvent("bufferedamountlow"));
    return hasConsumer;
  }
  return false;
}

export function closeNativeAfterBufferedSends(
  channel: RTCDataChannel,
  deadline: number,
  close: () => void,
): void {
  // Messages that a partially reliable channel gives up on are never received.
  const awaitsDelivery = channel.maxRetransmits == null && channel.maxPacketLifeTime == null;
  const poll = () => {
    if (channel._readyState === "closed") return;
    const nativeBufferedAmount = Number(channel._native?.bufferedAmount || 0);
    const pairedDeliveryDrained = channel._pendingPairedDeliveryBytes === 0;
    const nativeBufferDrained = channel._bufferedAmount === 0 && nativeBufferedAmount === 0;
    // Without a datachannel listener, the receiver holds the messages and the close in order.
    const receiver = channel._pairedChannel;
    const receiverHolds =
      receiver?._announcementPending && !receiver._pc._hasEventConsumer("datachannel");
    const drained =
      receiver && awaitsDelivery && !receiverHolds ? pairedDeliveryDrained : nativeBufferDrained;
    if (drained || Date.now() >= deadline) {
      setTimeout(close, CLOSE_FLUSH_DELAY_MS);
      return;
    }
    setTimeout(poll, CLOSE_FLUSH_POLL_INTERVAL_MS);
  };
  poll();
}
