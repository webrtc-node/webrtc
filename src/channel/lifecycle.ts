import { CLOSE_FLUSH_TIMEOUT_MS, REMOTE_CLOSE_MESSAGE_GRACE_MS } from "../constants";
import type { RTCDataChannel } from "../data-channel";
import { RTCError } from "../errors";
import { makeEvent, RTCErrorEvent } from "../events";
import type { RTCPeerConnection } from "../peer-connection";
import {
  abandonPendingSends,
  closeNativeAfterBufferedSends,
  releasePairedDeliveryHold,
} from "./send";

export function closeChannel(channel: RTCDataChannel) {
  if (channel._readyState === "closing" || channel._readyState === "closed") return;
  channel._readyState = "closing";
  if (!channel._pairedChannel) {
    channel._pc._pairDataChannelById(channel, channel._effectiveId());
  }
  const shouldDrainBeforeClose =
    channel._bufferedAmount > 0 ||
    channel._hasPendingSends() ||
    channel._pendingPairedDeliveryBytes > 0;
  if (!channel._nativeCloseScheduled) {
    channel._nativeCloseScheduled = true;
    // One deadline covers the sends that are not finished and the buffered data.
    const deadline = Date.now() + CLOSE_FLUSH_TIMEOUT_MS;
    const closeNative = () => {
      if (channel._readyState === "closed") return;
      const close = () => {
        if (channel._readyState === "closed") return;
        channel._native.close();
        // The send worker closes the native channel. Until then it still holds the id,
        // which a new channel can take as soon as this one is closed.
        const finish = () => {
          if (channel._readyState !== "closing") return;
          if (channel._native.isClosed || Date.now() >= deadline) channel._handleClose();
          else setTimeout(finish, 0);
        };
        setTimeout(finish, 0);
      };
      if (shouldDrainBeforeClose) {
        closeNativeAfterBufferedSends(channel, deadline, close);
      } else {
        setImmediate(close);
      }
    };
    if (channel._hasPendingSends()) {
      const timer = setTimeout(() => abandonPendingSends(channel), CLOSE_FLUSH_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        closeNative();
      };
      channel._sendTail.then(finish, finish);
    } else {
      closeNative();
    }
  }
}

export function queueNativeCloseEvent(channel: RTCDataChannel, peerFailure = false) {
  if (channel._readyState === "closed") return;
  if (peerFailure) {
    channel._peerFailureClosePending = true;
    // Preserve preceding receive tasks. A local close still takes effect immediately.
    // A channel also stays open for its datachannel event and for held messages.
    if (
      channel._readyState === "open" &&
      !channel._announcementPending &&
      !channel._nativeEventDrainActive &&
      !channel._queuedMessageEvents.length
    ) {
      channel._readyState = "closing";
    }
  }
  if (channel._nativeCloseEventQueued) return;
  channel._nativeCloseEventQueued = true;
  deferRemoteCloseUntilMessagesFlushed(channel, () => {
    channel._nativeCloseEventQueued = false;
    if (channel._dataRejected) {
      finishRejection(channel);
    } else if (channel._peerFailureClosePending) {
      channel._peerFailureClosePending = false;
      channel._handlePeerConnectionFailure();
    } else {
      handleNativeCloseEvent(channel);
    }
  });
}

function deferRemoteCloseUntilMessagesFlushed(channel: RTCDataChannel, callback: () => void): void {
  const notBefore = Date.now() + REMOTE_CLOSE_MESSAGE_GRACE_MS;
  const closeAfterMessages = () => {
    if (channel._readyState === "closed") return;
    if (
      Date.now() < notBefore ||
      isAnnouncementDue(channel) ||
      channel._messageEventGateActive ||
      channel._messageEventFlushScheduled ||
      channel._queuedMessageEvents.length > 0
    ) {
      setTimeout(closeAfterMessages, 0);
      return;
    }
    callback();
  };
  setTimeout(closeAfterMessages, 0);
}

// The datachannel event and the messages behind it come before the close.
// Without a listener for that event there is nothing to wait for.
function isAnnouncementDue(channel: RTCDataChannel) {
  return (
    channel._nativeEventDrainActive ||
    (channel._announcementPending && channel._pc._hasEventConsumer("datachannel"))
  );
}

function handleNativeCloseEvent(channel: RTCDataChannel) {
  if (channel._readyState === "open") {
    channel._readyState = "closing";
    channel.dispatchEvent(makeEvent("closing"));
    setImmediate(() => channel._finishRemoteClose());
  } else if (channel._readyState === "connecting" && exceedsOpenLimit(channel)) {
    handleClose(channel, openSizeError());
  } else if (
    channel._readyState === "connecting" &&
    channel._createdLocally &&
    channel._native.id === null &&
    !hasAssociationEnded(channel._pc)
  ) {
    // Native closes the channels that got no stream when SCTP connected.
    handleClose(channel, noStreamError());
  } else {
    channel._handleClose();
  }
}

// The end of the association closes the channels, and its own event can arrive after theirs.
function hasAssociationEnded(pc: RTCDataChannel["_pc"]) {
  return (
    pc._closed ||
    pc._associationEnded ||
    ["disconnected", "failed", "closed"].includes(pc._native?.connectionState ?? "")
  );
}

export function finishRemoteClose(channel: RTCDataChannel) {
  if (channel._readyState !== "closing") return;
  // ICE can report "disconnected" for a peer that still responds. That alone
  // does not turn a close by the peer into a failure.
  const pc = channel._pc;
  const peerFailed =
    hasAssociationEnded(pc) || pc._remoteTransportClosed || pc.connectionState === "failed";
  if (peerFailed) channel._handlePeerConnectionFailure();
  else channel._handleClose();
}

export function handlePeerConnectionFailure(channel: RTCDataChannel) {
  if (channel._readyState === "closed") return;
  if (channel._readyState === "open") {
    channel._readyState = "closing";
  }
  channel.dispatchEvent(
    new RTCErrorEvent("error", {
      error: new RTCError(
        {
          errorDetail: "sctp-failure",
          sctpCauseCode: null,
        },
        "The SCTP association was closed",
      ),
    }),
  );
  channel._handleClose();
}

export function exceedsStreamLimit(
  channel: RTCDataChannel,
  limit = channel._pc._currentSctpMaxChannels(),
) {
  // Native assigns in-band streams after reporting Connected. A null
  // stream here is not evidence that assignment failed.
  const id = channel._native.id;
  return id !== null && limit !== null && id >= limit;
}

function exceedsOpenLimit(channel: RTCDataChannel) {
  return (
    channel._createdLocally &&
    !channel.negotiated &&
    channel._pc._openMessageTooLarge(channel.label, channel.protocol)
  );
}

function openSizeError() {
  return new RTCError(
    { errorDetail: "data-channel-failure" },
    "The channel OPEN exceeds maxMessageSize",
  );
}

// The peer's limit can become known only after the channel was created.
export function canAnnounceOpen(channel: RTCDataChannel) {
  if (!channel._createdLocally) return true;
  if (exceedsStreamLimit(channel)) return false;
  if (!exceedsOpenLimit(channel)) return true;
  failChannelCreation(channel, openSizeError());
  return false;
}

export function failChannelCreation(channel: RTCDataChannel, error?: RTCError) {
  // Announce the failure in its own task after the transport state change.
  setImmediate(() => {
    if (channel._readyState !== "connecting") return;
    channel._native.close();
    handleClose(channel, error ?? noStreamError());
  });
}

// The answer did not accept the data section, so nothing carries the channel.
export function rejectChannel(channel: RTCDataChannel) {
  if (channel._readyState === "closed" || channel._dataRejected) return;
  channel._dataRejected = true;
  if (channel._announcementPending) {
    // Use the bounded late-listener queue. A timer must not overtake held messages.
    if (!channel._queuedNativeEvents.some((event) => event.type === "close")) {
      channel._holdNativeEvents([
        { target: "datachannel", type: "close", channelId: channel._native.bindingId },
      ]);
    }
    return;
  }
  if (channel._nativeEventDrainActive || channel._queuedMessageEvents.length) {
    channel._queueNativeCloseEvent();
    return;
  }
  finishRejection(channel);
}

function finishRejection(channel: RTCDataChannel) {
  if (channel._readyState === "closed") return;
  if (channel._readyState === "closing") {
    channel._handleClose();
    return;
  }
  channel._readyState = "closing";
  channel.dispatchEvent(makeEvent("closing"));
  const message = "The data channels were rejected";
  handleClose(channel, new RTCError({ errorDetail: "data-channel-failure" }, message));
}

function noStreamError() {
  return new RTCError(
    { errorDetail: "data-channel-failure" },
    "No SCTP stream is available for this data channel",
  );
}

export function handleClose(channel: RTCDataChannel, error?: RTCError) {
  if (channel._readyState === "closed") return;
  channel._readyState = "closed";
  channel._cancelBlobRead?.();
  channel._queuedNativeEvents.length = 0;
  channel._queuedMessageEvents.length = 0;
  channel._queuedMessageEventIndex = 0;
  channel._pc._receiveWindow.release(channel);
  channel._resumePairedDelivery();
  releasePairedDeliveryHold(channel);
  if (channel._pairedChannel) releasePairedDeliveryHold(channel._pairedChannel);
  if (channel._pairedChannel?._pairedChannel === channel)
    channel._pairedChannel._pairedChannel = null;
  channel._pairedChannel = null;
  channel._pc._unregisterDataChannelId(channel);
  if (channel._pc._channels.get(channel._native.bindingId) === channel) {
    channel._pc._channels.delete(channel._native.bindingId);
  }
  channel._pc._releaseRemoteCloseEvents();
  if (error) channel.dispatchEvent(new RTCErrorEvent("error", { error }));
  channel.dispatchEvent(makeEvent("close"));
}

export function announceOpenAfterDataChannelEvent(channel: RTCDataChannel) {
  if (!channel._openEventPending) return;
  channel._openEventPending = false;
  setImmediate(() => {
    if (channel._readyState === "open") dispatchOpenEvent(channel);
  });
}

export function dispatchOpenEvent(channel: RTCDataChannel) {
  if (channel._openEventDispatched || channel._readyState !== "open") return;
  const pendingIcePeer = pendingIceEventPeer(channel);
  if (pendingIcePeer) {
    if (channel._openEventDeferredForIce) return;
    channel._openEventDeferredForIce = true;
    pendingIcePeer._afterDeferredIceEventsFlushed(() => {
      channel._openEventDeferredForIce = false;
      dispatchOpenEvent(channel);
      channel._scheduleMessageEventFlush();
    });
    return;
  }
  const pendingDataChannelPeer = pendingDataChannelAnnouncementPeer(channel);
  if (pendingDataChannelPeer) {
    if (channel._openEventDeferredForDataChannel) return;
    channel._openEventDeferredForDataChannel = true;
    pendingDataChannelPeer._afterDataChannelAnnouncementSettled(
      channel._effectiveId(),
      (settled: boolean) => {
        channel._openEventDeferredForDataChannel = false;
        if (!settled) channel._openEventDataChannelDeferralExpired = true;
        dispatchOpenEvent(channel);
        channel._scheduleMessageEventFlush();
      },
    );
    return;
  }
  channel._pc._finishSctpConnectedTransition();
  if (channel._openEventDispatched || channel._readyState !== "open") return;
  channel._openEventDispatched = true;
  channel.dispatchEvent(makeEvent("open"));
}

function pendingIceEventPeer(channel: RTCDataChannel) {
  const peers = [channel._pc, channel._pc._pairedPeer].filter((peer): peer is RTCPeerConnection =>
    Boolean(peer),
  );
  return peers.find((peer) => peer._hasPendingDeferredIceEvents());
}

function pendingDataChannelAnnouncementPeer(channel: RTCDataChannel) {
  if (channel._openEventDataChannelDeferralExpired) return null;
  if (!channel._createdLocally || channel.negotiated) return null;
  const id = channel._effectiveId();
  const peer = channel._pc._pairedPeer;
  if (!peer || peer._closed || id == null || !peer._hasEventConsumer("datachannel")) return null;
  return peer._hasSettledDataChannelAnnouncement(id) ? null : peer;
}

export function repairMissedOpenEvent(channel: RTCDataChannel) {
  if (channel._readyState !== "connecting" || channel._native.isClosed || !channel._native.isOpen)
    return false;
  if (!canAnnounceOpen(channel)) return false;
  // Native can be ahead of the ICE states that still have to reach JavaScript.
  if (channel._pc._hasPendingDeferredIceEvents() || channel._pc._isIceConnecting()) return false;
  channel._readyState = "open";
  channel._pc._registerDataChannelId(channel);
  if (channel._announcementPending) {
    channel._openEventPending = true;
  } else {
    dispatchOpenEvent(channel);
  }
  return true;
}
