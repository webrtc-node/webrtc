import { markPairedDeliveryReceived } from "../compatibility/local-peers";
import { MESSAGE_CONSUMER_GATE_TIMEOUT_MS } from "../constants";
import type { MessagePayload, RTCDataChannel } from "../data-channel";
import { dispatchDirectEvent, makeDataMessageEvent } from "../events";
import { byteLength } from "../webidl";

export function queueMessageEvent(channel: RTCDataChannel, event: MessagePayload): void {
  if (channel._peerFailureClosePending) return;
  channel._queuedMessageEvents.push(event);
  channel._pc._receiveWindow.add(channel, [event]);
  channel._scheduleMessageEventFlush();
}

export function queueMessageEvents(channel: RTCDataChannel, events: MessagePayload[]): void {
  if (channel._peerFailureClosePending) return;
  channel._pc._receiveWindow.add(channel, events);
  queueCountedMessageEvents(channel, events);
}

// For messages that the receive window already counts. They can have been held
// since before the peer failed, so they are still delivered.
export function queueCountedMessageEvents(channel: RTCDataChannel, events: MessagePayload[]): void {
  for (const event of events) channel._queuedMessageEvents.push(event);
  channel._scheduleMessageEventFlush();
}

export function scheduleMessageEventFlush(channel: RTCDataChannel) {
  if (channel._messageEventFlushScheduled || !channel._queuedMessageEvents.length) return;
  channel._messageEventFlushScheduled = true;
  channel._pc._messageScheduler.enqueue(channel);
}

export function flushQueuedMessageEvents(channel: RTCDataChannel) {
  if (channel._readyState !== "open") {
    // The remote sender can still be waiting for transport receipts during close.
    // Retire them without dispatching messages or cancelling this side's sends.
    if (channel._readyState === "closing" && channel._pairedChannel) {
      for (let i = channel._queuedMessageEventIndex; i < channel._queuedMessageEvents.length; i++) {
        const event = channel._queuedMessageEvents[i];
        if (event) markPairedDeliveryReceived(channel, event);
      }
    }
    channel._queuedMessageEvents.length = 0;
    channel._queuedMessageEventIndex = 0;
    channel._pc._receiveWindow.release(channel);
    return;
  }

  const pendingPeer =
    channel._pc._operationsPending > 0
      ? channel._pc
      : (channel._pc._pairedPeer?._operationsPending ?? 0) > 0
        ? channel._pc._pairedPeer
        : null;
  if (pendingPeer) {
    pendingPeer._afterOperationsIdle(() => channel._scheduleMessageEventFlush());
    return;
  }

  if (channel._messageEventGateActive) return;
  // A deferred open event resumes delivery once it has been dispatched.
  if (channel._openEventDeferredForIce || channel._openEventDeferredForDataChannel) return;
  // While receiving is paused, the sender can only drain once messages are delivered.
  if (channel._pairedChannel?._pairedDeliveryWaiting && !channel._pc._receiveWindow.paused) return;
  if (channel._messageConsumerGateActive && !channel._hasEventConsumer("message")) return;
  if (channel._messageConsumerGateActive) channel._messageConsumerGateActive = false;

  const event = channel._queuedMessageEvents[channel._queuedMessageEventIndex];
  if (!event) return;
  if (markPairedDeliveryReceived(channel, event)) {
    // Already posted callbacks can run before the sender's drain check.
    // Resume only after that check and its low-water continuations.
    channel._messageEventFlushScheduled = true;
    setImmediate(() => {
      channel._messageEventFlushScheduled = false;
      channel._flushQueuedMessageEvents();
    });
    return;
  }

  // The queue is only compacted now and then. It must not keep a delivered message.
  channel._queuedMessageEvents[channel._queuedMessageEventIndex++] = undefined;
  channel._pc._receiveWindow.release(channel, event);
  channel._messagesReceived++;
  channel._bytesReceived +=
    typeof event.data === "string" ? byteLength(event.data) : event.data.byteLength;
  const messageEvent = makeDataMessageEvent(convertMessage(channel, event));
  if (channel._onmessage && channel._messageEventListenerCount === 0) {
    dispatchDirectEvent(channel, messageEvent, channel._onmessage);
  } else {
    channel.dispatchEvent(messageEvent);
  }

  if (channel._queuedMessageEventIndex >= channel._queuedMessageEvents.length) {
    channel._queuedMessageEvents.length = 0;
    channel._queuedMessageEventIndex = 0;
    return;
  }
  if (channel._queuedMessageEventIndex > 1024) {
    channel._queuedMessageEvents.splice(0, channel._queuedMessageEventIndex);
    channel._queuedMessageEventIndex = 0;
  }
  // Give microtasks a chance to replace listeners before the next message.
  channel._scheduleMessageEventFlush();
}

export function dispatchNativeMessageBatch(
  channel: RTCDataChannel,
  events: MessagePayload[],
): boolean {
  if (channel._readyState === "closed" || channel._peerFailureClosePending) return true;
  if (channel._queuedMessageEvents.length > 0 || !channel._hasEventConsumer("message"))
    return false;
  for (const event of events) channel._queuedMessageEvents.push(event);
  channel._pc._receiveWindow.add(channel, events);
  channel._flushQueuedMessageEvents();
  return true;
}

export function gateMessageEventsAfterAnnouncement(channel: RTCDataChannel) {
  if (channel._messageEventGateActive) return;
  channel._messageEventGateActive = true;
  setImmediate(() => {
    setImmediate(() => {
      channel._messageEventGateActive = false;
      channel._scheduleMessageEventFlush();
    });
  });
}

export function gateMessageEventsUntilConsumer(channel: RTCDataChannel) {
  if (channel._hasEventConsumer("message")) return;
  channel._messageConsumerGateActive = true;
  if (channel._messageConsumerGateTimer) clearTimeout(channel._messageConsumerGateTimer);
  // A fallback only; it must not keep the process alive on its own.
  channel._messageConsumerGateTimer = setTimeout(
    () => releaseMessageConsumerGate(channel),
    MESSAGE_CONSUMER_GATE_TIMEOUT_MS,
  );
  channel._messageConsumerGateTimer.unref?.();
}

export function releaseMessageConsumerGate(channel: RTCDataChannel) {
  if (channel._messageConsumerGateTimer) {
    clearTimeout(channel._messageConsumerGateTimer);
    channel._messageConsumerGateTimer = null;
  }
  if (!channel._messageConsumerGateActive) return;
  channel._messageConsumerGateActive = false;
  channel._scheduleMessageEventFlush();
}

function convertMessage(channel: RTCDataChannel, event: MessagePayload): unknown {
  if (!event.binary) return event.data;
  if (channel._binaryType === "blob" && typeof Blob !== "undefined") {
    return new Blob([event.data]);
  }
  return event.data;
}
