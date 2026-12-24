import { MAX_REMOTE_ICE_CANDIDATES } from "../constants";
import { makeDOMException, mapNativeError } from "../errors";
import type { RTCPeerConnection } from "../peer-connection";
import type { CandidateInitLike, NormalizedCandidateInit } from "../sdp";
import {
  appendRemoteCandidateToDescription,
  dataSectionMid,
  isDataTransportCandidate,
  parseSdpMediaSections,
  RTCIceCandidate,
  resolveCandidateMid,
  sameCandidate,
  selectCandidateSections,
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
    const { targets } = selectCandidateSections(pc._remoteDescription, normalized);
    if (targets.some((section) => section.lines.includes("a=end-of-candidates"))) return;
    const nativeCandidate = normalized.toJSON();
    if (nativeCandidate.sdpMid === null) {
      nativeCandidate.sdpMid = resolveCandidateMid(pc._remoteDescription, normalized);
    }
    const parsedDescription = parseSdpMediaSections(pc._remoteDescription?.sdp);
    if (!isDataTransportCandidate(parsedDescription, normalized)) {
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    if (shouldDeferRemoteCandidateUntilLocalAnswer(pc)) {
      queuePendingRemoteCandidatesForNative(pc, [normalized]);
    } else if (!remoteCandidateBudgetReached(pc)) {
      addNativeRemoteCandidate(pc, nativeCandidate);
    }
    const accepted = new RTCIceCandidate(nativeCandidate);
    rememberRemoteIceCandidate(pc, accepted);
    pc._iceTransport()?._rememberSignaledAddress(accepted);
    refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
  } catch (error) {
    throw mapNativeError(error, "OperationError");
  }
}

// Candidates past the limit are accepted but not used, as in browsers.
function remoteCandidateBudgetReached(pc: RTCPeerConnection): boolean {
  return pc._remoteCandidatesForwardedToNative >= MAX_REMOTE_ICE_CANDIDATES;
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
  if (pc._remoteIceCandidates.length >= MAX_REMOTE_ICE_CANDIDATES) return;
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

function addNativeRemoteCandidate(pc: RTCPeerConnection, candidate: CandidateInitLike) {
  // Native only knows the data section, under the mid it negotiated.
  const mid = pc._nativeDataMid() ?? dataSectionMid(pc._remoteDescription);
  pc._ensureNativePeerConnection().addRemoteCandidate({ ...candidate, sdpMid: mid });
  pc._remoteCandidatesForwardedToNative += 1;
}

function shouldDeferRemoteCandidateUntilLocalAnswer(pc: RTCPeerConnection) {
  return pc._remoteDescription?.type === "offer" && pc._signalingState === "have-remote-offer";
}

export function queuePendingRemoteCandidatesForNative(
  pc: RTCPeerConnection,
  candidates: NormalizedCandidateInit[],
) {
  for (const candidate of candidates) {
    if (!candidate?.candidate) continue;
    if (
      pc._remoteCandidatesForwardedToNative + pc._pendingRemoteCandidatesForNative.length >=
      MAX_REMOTE_ICE_CANDIDATES
    ) {
      break;
    }
    if (!pc._pendingRemoteCandidatesForNative.some((entry) => sameCandidate(entry, candidate))) {
      pc._pendingRemoteCandidatesForNative.push(candidate);
    }
  }
}

export function flushPendingRemoteCandidatesForNative(pc: RTCPeerConnection) {
  if (!pc._remoteDescription || shouldDeferRemoteCandidateUntilLocalAnswer(pc)) return;
  const candidates = pc._pendingRemoteCandidatesForNative.splice(0);
  for (const candidate of candidates) {
    if (remoteCandidateBudgetReached(pc)) break;
    try {
      addNativeRemoteCandidate(pc, candidate.toJSON());
    } catch (error) {
      throw mapNativeError(error, "OperationError");
    }
  }
}
