import {
  registerLocalDescriptionForPairing,
  unregisterLocalDescriptionsForPairing,
} from "../compatibility/local-peers";
import { makeEvent } from "../events";
import type { RTCPeerConnection } from "../peer-connection";
import type { RTCSessionDescription as SessionDescriptionType } from "../sdp";
import { hasDataMediaSection } from "../sdp";
import { nextTask } from "../timing";

export function implicitLocalDescriptionType(pc: RTCPeerConnection) {
  return pc._signalingState === "have-remote-offer" || pc._signalingState === "have-local-pranswer"
    ? "answer"
    : "offer";
}

export function descriptionSignalingState(pc: RTCPeerConnection) {
  if (pc._closed) return "closed";
  // A provisional answer is pending alongside the offer it answers, so it
  // must be checked first.
  if (pc._pendingLocalDescription?.type === "pranswer") return "have-local-pranswer";
  if (pc._pendingRemoteDescription?.type === "pranswer") return "have-remote-pranswer";
  if (pc._pendingLocalDescription?.type === "offer") return "have-local-offer";
  if (pc._pendingRemoteDescription?.type === "offer") return "have-remote-offer";
  return "stable";
}

export function syncSignalingStateFromDescriptions(pc: RTCPeerConnection) {
  if (pc._jsOnlyIceRestartOfferPending) {
    pc._signalingState = "have-local-offer";
    return;
  }
  pc._signalingState = descriptionSignalingState(pc);
}

export function setPendingLocalDescription(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  pc._pendingLocalDescription = description;
  pc._localDescription = description || pc._currentLocalDescription;
}

export function commitLocalDescription(
  pc: RTCPeerConnection,
  description = pc._pendingLocalDescription || pc._localDescription,
) {
  if (description) pc._currentLocalDescription = description;
  pc._pendingLocalDescription = null;
  pc._localDescription = pc._currentLocalDescription;
}

export function rollbackLocalDescription(pc: RTCPeerConnection) {
  pc._jsOnlyIceRestartOfferPending = false;
  if (pc._restartIceOffered) {
    pc._restartIceOffered = false;
    pc._restartIceRequested = true;
    pc._iceRestartPending = true;
  }
  pc._pendingLocalDescription = null;
  pc._localDescription = pc._currentLocalDescription;
}

// Candidates belong to an applied description. Drop those of the rolled-back
// initial offer until the next local description replays them.
export function rollbackCandidateGathering(pc: RTCPeerConnection) {
  pc._iceGatheringState = "new";
  pc._candidateGatheringRolledBack = pc._native !== null && pc._native.iceGatheringState !== "new";
  pc._deferredIceEvents = pc._deferredIceEvents.filter(
    (event) => event.type !== "localcandidate" && event.type !== "icegatheringstatechange",
  );
}

export function restoreLocalTransportAfterRollback(pc: RTCPeerConnection) {
  // An established data transport keeps its ICE generation when an offer is
  // rolled back. Discard the offer's registration, not that generation.
  const established =
    hasDataMediaSection(pc._currentLocalDescription) &&
    hasDataMediaSection(pc._currentRemoteDescription);
  if (!established) pc._localIceCandidates = [];
  unregisterLocalDescriptionsForPairing(pc, { keepPeer: established });
  if (established) registerLocalDescriptionForPairing(pc);
}

export function setPendingRemoteDescription(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  if (description?.type === "offer" && description.sdp !== pc._pendingRemoteDescription?.sdp) {
    pc._lastCreatedAnswer = null;
  }
  pc._pendingRemoteDescription = description;
  pc._remoteDescription = description || pc._currentRemoteDescription;
}

export function commitRemoteDescription(
  pc: RTCPeerConnection,
  description = pc._pendingRemoteDescription || pc._remoteDescription,
) {
  if (description) pc._currentRemoteDescription = description;
  pc._pendingRemoteDescription = null;
  pc._remoteDescription = pc._currentRemoteDescription;
}

export function rollbackRemoteDescription(pc: RTCPeerConnection) {
  pc._pendingRemoteDescription = null;
  pc._remoteDescription = pc._currentRemoteDescription;
}

export async function implicitRollbackLocalDescription(pc: RTCPeerConnection) {
  const previousState = pc._signalingState;
  const previousGatheringState = pc._iceGatheringState;
  const rollingBackInitialOffer = !pc._currentLocalDescription;
  const nativeBackedRollback =
    !pc._jsOnlyIceRestartOfferPending && hasDataMediaSection(pc._localDescription);
  if (nativeBackedRollback) {
    pc._suppressNextNativeSignalingState = "stable";
    try {
      pc._ensureNativePeerConnection().setLocalDescription("rollback");
    } catch (error) {
      pc._suppressNextNativeSignalingState = null;
      throw error;
    }
  }
  rollbackLocalDescription(pc);
  pc._restoreIceGeneration();
  restoreLocalTransportAfterRollback(pc);
  pc._syncStatesFromNative();
  pc._signalingState = "stable";
  if (rollingBackInitialOffer) rollbackCandidateGathering(pc);
  pc._refreshIceRole();
  pc._updateSctpTransport();
  if (previousGatheringState !== pc._iceGatheringState) {
    pc.dispatchEvent(makeEvent("icegatheringstatechange"));
    pc._iceTransport()?.dispatchEvent(makeEvent("gatheringstatechange"));
  }
  if (previousState !== pc._signalingState) pc._dispatchSignalingStateChange();
  await nextTask();
  if (pc._suppressNextNativeSignalingState === "stable")
    pc._suppressNextNativeSignalingState = null;
}

export function refreshCurrentOrPendingLocalDescription(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  if (!description) return;
  pc._localDescription = description;
  if (pc._pendingLocalDescription?.type === description.type) {
    pc._pendingLocalDescription = description;
  } else {
    pc._currentLocalDescription = description;
  }
}

export function refreshCurrentOrPendingRemoteDescription(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  if (!description) return;
  pc._remoteDescription = description;
  if (pc._pendingRemoteDescription?.type === description.type) {
    pc._pendingRemoteDescription = description;
  } else {
    pc._currentRemoteDescription = description;
  }
}
