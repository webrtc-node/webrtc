import type { RTCDataChannel } from "../data-channel";
import type { RTCPeerConnection } from "../peer-connection";
import { dtlsSetupFromDescription, isAnswer } from "../sdp";

export function pendingChannelEvents(pc: RTCPeerConnection, bindingId: number) {
  // A retired binding has no future announcement, even if its SCTP stream
  // is reused. Only native can distinguish it from an incoming binding.
  if (!pc._native?.isDataChannelPending(bindingId)) return;
  let pending = pc._pendingNativeDataChannelEvents.get(bindingId);
  if (!pending) {
    pending = [];
    pc._pendingNativeDataChannelEvents.set(bindingId, pending);
  }
  return pending;
}

export function registerDataChannelId(
  pc: RTCPeerConnection,
  channel: RTCDataChannel,
  id = channel._effectiveId(),
) {
  if (id == null || channel.readyState === "closed") return;
  if (channel._registeredDataChannelId === id) return;
  pc._unregisterDataChannelId(channel);
  const existing = pc._usedDataChannelIds.get(id);
  // Native frees a stream before JavaScript finishes closing its old channel.
  if (existing && existing !== channel && !existing._native.isClosed) return;
  channel._registeredDataChannelId = id;
  pc._usedDataChannelIds.set(id, channel);
  pc._pairDataChannelById(channel, id);
}

export function flushPendingNativeDataChannelEvents(
  pc: RTCPeerConnection,
  channel: RTCDataChannel,
  channelId: number,
) {
  const events = pc._pendingNativeDataChannelEvents.get(channelId);
  if (!events) return;
  pc._pendingNativeDataChannelEvents.delete(channelId);
  for (const event of events) {
    if (channel.readyState === "closed") return;
    if (channel._announcementPending || channel._nativeEventDrainActive) {
      channel._holdNativeEvents([event]);
    } else {
      channel._handleNativeEvent(event, true);
    }
  }
}

export function unregisterDataChannelId(pc: RTCPeerConnection, channel: RTCDataChannel) {
  const id = channel._registeredDataChannelId;
  if (id == null) return;
  if (pc._usedDataChannelIds.get(id) === channel) {
    pc._usedDataChannelIds.delete(id);
  }
  channel._registeredDataChannelId = null;
}

// A channel that closed before its announcement only waits for a listener. Its
// stream is free again.
function holdsDataChannelId(channel: RTCDataChannel) {
  if (channel.readyState === "closed") return false;
  return !(channel._announcementPending && channel._native.isClosed);
}

export function isDataChannelIdInUse(pc: RTCPeerConnection, id: number) {
  let channel = pc._usedDataChannelIds.get(id);
  if (channel && holdsDataChannelId(channel)) return true;
  if (!pc._dataChannelIdRefreshNeeded) return false;

  let refreshStillNeeded = false;
  for (const currentChannel of pc._channels.values()) {
    if (!holdsDataChannelId(currentChannel)) continue;
    const effectiveId = currentChannel._effectiveId();
    if (effectiveId == null) {
      refreshStillNeeded = true;
      continue;
    }
    pc._registerDataChannelId(currentChannel, effectiveId);
  }
  pc._dataChannelIdRefreshNeeded = refreshStillNeeded;
  channel = pc._usedDataChannelIds.get(id);
  return Boolean(channel && holdsDataChannelId(channel));
}

function dataChannelIdParityFromDtlsRole(pc: RTCPeerConnection) {
  if (!isAnswer(pc._remoteDescription)) return null;
  if (pc._localDescription?.type !== "offer") return null;
  const setup = dtlsSetupFromDescription(pc._remoteDescription);
  if (setup === "passive") return 0;
  if (setup === "active") return 1;
  return null;
}

function nextAvailableDataChannelId(pc: RTCPeerConnection, parity: number) {
  for (let id = parity; id <= 65534; id += 2) {
    if (!isDataChannelIdInUse(pc, id)) return id;
  }
  return null;
}

export function assignDataChannelIdsFromDtlsRole(pc: RTCPeerConnection) {
  const parity = dataChannelIdParityFromDtlsRole(pc);
  if (parity === null) return;
  for (const channel of pc._channels.values()) {
    if (channel.negotiated || channel._effectiveId() != null || channel.readyState === "closed")
      continue;
    const id = nextAvailableDataChannelId(pc, parity);
    if (id === null) {
      channel._handlePeerConnectionFailure();
      continue;
    }
    channel._assignId(id);
  }
}
