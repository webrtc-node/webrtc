import { releasePairedDeliveryHold } from "../channel/send";
import { MAX_LOCAL_DESCRIPTION_PAIRING_KEYS } from "../constants";
import type { MessagePayload, RTCDataChannel } from "../data-channel";
import type { RTCPeerConnection } from "../peer-connection";
import type { RTCSessionDescription as SessionDescriptionType } from "../sdp";
import { isAnswer } from "../sdp";
import { byteLength } from "../webidl";
import {
  descriptionPairingKey,
  localDescriptionOwnerFinalizer,
  localDescriptionOwners,
} from "./pairing";

// Gathering can produce more snapshots than the registry can hold. Keep
// the two forms applications can signal before any candidates arrive.
const appliedKeys = new WeakMap<RTCPeerConnection, Set<string>>();

export function registerAppliedLocalDescription(
  pc: RTCPeerConnection,
  input: SessionDescriptionType | null,
) {
  const keys = new Set<string>();
  appliedKeys.set(pc, keys);
  for (const description of [input, pc._localDescription]) {
    const key = descriptionPairingKey(description);
    if (!key || keys.has(key)) continue;
    keys.add(key);
    registerLocalDescriptionForPairing(pc, description);
  }

  // The caller can apply the answer before the callee does. Complete only
  // the reciprocal link for that exact answer, without applying any SDP.
  const caller = pc._pairedPeer;
  if (!caller || caller._closed || caller._pairedPeer || !isAnswer(pc._localDescription)) return;
  const remoteKey = descriptionPairingKey(caller._remoteDescription);
  if (remoteKey && keys.has(remoteKey))
    pairWithRemoteDescription(caller, caller._remoteDescription);
}

export function registerLocalDescriptionForPairing(
  pc: RTCPeerConnection,
  description = pc._localDescription,
) {
  if (pc._closed) return;
  const key = descriptionPairingKey(description);
  if (!key) return;
  localDescriptionOwners.set(key, new WeakRef(pc));
  if (pc._localDescriptionPairingKeys.size === 0) {
    localDescriptionOwnerFinalizer.register(pc, pc._localDescriptionPairingKeys, pc);
  }
  pc._localDescriptionPairingKeys.delete(key);
  pc._localDescriptionPairingKeys.add(key);
  // A remote peer can only apply one of the latest local descriptions, so
  // bound the registry for long-lived peers that renegotiate repeatedly.
  for (const oldKey of pc._localDescriptionPairingKeys) {
    if (pc._localDescriptionPairingKeys.size <= MAX_LOCAL_DESCRIPTION_PAIRING_KEYS) break;
    if (appliedKeys.get(pc)?.has(oldKey)) continue;
    pc._localDescriptionPairingKeys.delete(oldKey);
    if (localDescriptionOwners.get(oldKey)?.deref() === pc) localDescriptionOwners.delete(oldKey);
  }
}

export function unregisterLocalDescriptionsForPairing(
  pc: RTCPeerConnection,
  { keepPeer = false } = {},
) {
  appliedKeys.delete(pc);
  localDescriptionOwnerFinalizer.unregister(pc);
  for (const key of pc._localDescriptionPairingKeys) {
    const owner = localDescriptionOwners.get(key)?.deref();
    if (!owner || owner === pc) localDescriptionOwners.delete(key);
  }
  pc._localDescriptionPairingKeys.clear();
  if (keepPeer) return;
  if (pc._pairedPeer?._pairedPeer === pc) pc._pairedPeer._pairedPeer = null;
  pc._pairedPeer = null;
}

export function pairWithRemoteDescription(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  const key = descriptionPairingKey(description);
  if (!key) return;
  const peerRef = localDescriptionOwners.get(key);
  const peer = peerRef?.deref();
  const ownCreatedOffer =
    description?.type === "offer" && pc._lastCreatedOffer?.sdp === description.sdp;
  if (!peer) {
    if (peerRef) localDescriptionOwners.delete(key);
    pc._selfRemoteDescription = ownCreatedOffer;
    return;
  }
  if (peer === pc) {
    pc._selfRemoteDescription = true;
    return;
  }
  if (peer._closed) return;
  pc._selfRemoteDescription = false;
  // A copied offer can identify its author, but cannot identify the answerer.
  // Keep the initial hint local until both sides have applied each other's SDP.
  if (peer._pairedPeer !== pc) {
    if (!peer._remoteDescription && !pc._pairedPeer) pc._pairedPeer = peer;
    return;
  }
  pc._pairedPeer = peer;
  pc._pairExistingDataChannels();
  peer._pairExistingDataChannels();
}

export function pairExistingDataChannels(pc: RTCPeerConnection) {
  for (const channel of pc._channels.values()) {
    const id = channel.id;
    if (id != null) pc._pairDataChannelById(channel, id);
  }
}

export function pairDataChannelById(
  pc: RTCPeerConnection,
  channel: RTCDataChannel,
  id: number | null,
) {
  if (pc._pairedPeer?._pairedPeer !== pc || id == null || channel.readyState === "closed") return;
  // A closed stream can already carry a newer channel with the same id.
  if (channel._native.isClosed) return;
  for (const peerChannel of pc._pairedPeer._channels.values()) {
    if (peerChannel.readyState === "closed" || peerChannel._native.isClosed) continue;
    if (peerChannel.id === id) {
      channel._pairedChannel = peerChannel;
      peerChannel._pairedChannel = channel;
      return;
    }
  }
}

export function markPairedDeliveryReceived(
  channel: RTCDataChannel,
  event: MessagePayload,
): boolean {
  if (event._pairedDeliveryReceived) return false;
  const sender = channel._pairedChannel;
  if (!sender || sender.readyState === "closed") return false;
  const size = event.binary
    ? (event.data as ArrayBuffer | undefined)?.byteLength || 0
    : byteLength(event.data || "");
  if (size <= 0) return false;
  event._pairedDeliveryReceived = true;
  sender._pendingPairedDeliveryBytes = Math.max(0, sender._pendingPairedDeliveryBytes - size);
  if (!sender._pendingPairedDeliveryBytes) releasePairedDeliveryHold(sender);
  // Receipts coordinate close. A delayed receipt can belong to an already
  // drained burst, so it must never debit newer sends. Give the final message
  // a chance to observe native drain even without a low-water listener.
  if (!sender._pendingBufferedAmountDecrease) return false;
  if (sender._pendingPairedDeliveryBytes > 0) {
    const threshold = sender._bufferedAmountLowThreshold;
    if (sender._bufferedAmount <= threshold || !sender._hasEventConsumer("bufferedamountlow")) {
      return false;
    }
    const deferred = sender._bufferedAmount - sender._pendingBufferedAmountDecrease;
    if (deferred + sender._native.bufferedAmount > threshold) return false;
  } else {
    // The native send worker may still be completing this handoff. Let its
    // existing drain notification or poll resume delivery in that case.
    sender._pairedDeliveryWaiting = true;
  }
  sender._scheduleBufferedAmountDecrease();
  return true;
}
