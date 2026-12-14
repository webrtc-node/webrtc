import { markExplicitIceCandidateExchange } from "../compatibility/local-peers";
import { makeDOMException, mapNativeError } from "../errors";
import type { RTCPeerConnection } from "../peer-connection";
import type { NormalizedCandidateInit } from "../sdp";
import {
  appendRemoteCandidateToDescription,
  RTCIceCandidate,
  resolveCandidateMid,
  sameCandidate,
} from "../sdp";
import { nextTask } from "../timing";
import { refreshCurrentOrPendingRemoteDescription } from "./descriptions";

export async function addIceCandidate(pc: RTCPeerConnection, normalized: NormalizedCandidateInit) {
  if (!pc.remoteDescription) {
    throw makeDOMException("Remote description is not set", "InvalidStateError");
  }
  try {
    await nextTask();
    if (pc._closed) return new Promise<never>(() => {});
    const remoteDescription = appendRemoteCandidateToDescription(pc._remoteDescription, normalized);
    if (normalized.candidate === "") {
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    const nativeCandidate = normalized.toJSON();
    if (nativeCandidate.sdpMid === null) {
      nativeCandidate.sdpMid = resolveCandidateMid(pc._remoteDescription, normalized);
    }
    if (nativeCandidate.candidate) {
      rememberRemoteIceCandidate(
        pc,
        new RTCIceCandidate({
          candidate: nativeCandidate.candidate,
          sdpMid: nativeCandidate.sdpMid,
          sdpMLineIndex: nativeCandidate.sdpMLineIndex,
          usernameFragment: nativeCandidate.usernameFragment,
        }),
      );
      markExplicitIceCandidateExchange(pc);
    }
    if (shouldDeferRemoteCandidateUntilLocalAnswer(pc)) {
      queuePendingRemoteCandidatesForNative(pc, [normalized]);
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    pc._ensureNativePeerConnection().addRemoteCandidate(nativeCandidate);
    refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
  } catch (error) {
    throw mapNativeError(error, "OperationError");
  }
}

export async function addExchangedLocalCandidate(
  pc: RTCPeerConnection,
  candidate: NormalizedCandidateInit,
) {
  if (!candidate.candidate) return;
  pc._sameProcessIceCandidateExchange = true;
  if (pc._pairedPeer) pc._pairedPeer._sameProcessIceCandidateExchange = true;
  rememberRemoteIceCandidate(pc, candidate);
  markExplicitIceCandidateExchange(pc);
  if (!pc.remoteDescription) {
    if (!pc._pendingIce.some((entry) => sameCandidate(entry, candidate))) {
      pc._pendingIce.push(candidate);
    }
    return;
  }

  if (pc._remoteDescription?.sdp?.includes(candidate.candidate)) return;
  const nativeCandidate = candidate.toJSON();
  if (nativeCandidate.sdpMid === null) {
    nativeCandidate.sdpMid = resolveCandidateMid(pc._remoteDescription, candidate);
  }
  try {
    const remoteDescription = appendRemoteCandidateToDescription(pc._remoteDescription, candidate);
    if (shouldDeferRemoteCandidateUntilLocalAnswer(pc)) {
      queuePendingRemoteCandidatesForNative(pc, [candidate]);
    } else {
      pc._ensureNativePeerConnection().addRemoteCandidate(nativeCandidate);
    }
    refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
  } catch {
    // Exchanged local candidates are delivered from event handlers that do
    // not await addIceCandidate(); keep them best-effort like browser ICE.
  }
}

export function rememberLocalIceCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidate) {
  if (!candidate?.candidate) return;
  if (!pc._localIceCandidates.some((entry) => sameCandidate(entry, candidate))) {
    pc._localIceCandidates.push(candidate);
  }
}

export function rememberRemoteIceCandidate(
  pc: RTCPeerConnection,
  candidate: NormalizedCandidateInit,
) {
  if (!candidate?.candidate) return;
  // A trickled copy of an SDP candidate may omit its index and username
  // fragment. Keep distinct ICE generations and distinct media sections.
  const known = pc._remoteIceCandidates.some(
    (entry) =>
      sameCandidate(entry, candidate) ||
      (entry.candidate === candidate.candidate &&
        entry.sdpMid != null &&
        entry.sdpMid === candidate.sdpMid &&
        (entry.sdpMLineIndex == null ||
          candidate.sdpMLineIndex == null ||
          entry.sdpMLineIndex === candidate.sdpMLineIndex) &&
        (entry.usernameFragment == null ||
          candidate.usernameFragment == null ||
          entry.usernameFragment === candidate.usernameFragment)),
  );
  if (!known) {
    pc._remoteIceCandidates.push(candidate);
  }
}

function shouldDeferRemoteCandidateUntilLocalAnswer(pc: RTCPeerConnection) {
  return (
    pc._remoteDescription?.type === "offer" &&
    (pc._signalingState === "have-remote-offer" ||
      pc._pairedPeer?.signalingState === "have-local-offer" ||
      pc._operationsPending > 0 ||
      (pc._pairedPeer?._operationsPending ?? 0) > 0)
  );
}

export function queuePendingRemoteCandidatesForNative(
  pc: RTCPeerConnection,
  candidates: NormalizedCandidateInit[],
) {
  for (const candidate of candidates) {
    if (!candidate?.candidate) continue;
    if (!pc._pendingRemoteCandidatesForNative.some((entry) => sameCandidate(entry, candidate))) {
      pc._pendingRemoteCandidatesForNative.push(candidate);
    }
  }
}

export function flushPendingRemoteCandidatesForNative(pc: RTCPeerConnection) {
  if (!pc._remoteDescription || shouldDeferRemoteCandidateUntilLocalAnswer(pc)) return;
  const candidates = pc._pendingRemoteCandidatesForNative.splice(0);
  for (const candidate of candidates) {
    try {
      const nativeCandidate = candidate.toJSON();
      if (nativeCandidate.sdpMid === null) {
        nativeCandidate.sdpMid = resolveCandidateMid(pc._remoteDescription, candidate);
      }
      pc._ensureNativePeerConnection().addRemoteCandidate(nativeCandidate);
    } catch {
      // Same-process and inline SDP candidate races are best-effort.
    }
  }
}
