import { MAX_REMOTE_ICE_CANDIDATES } from "../constants";
import { makeDOMException, mapNativeError } from "../errors";
import type { RTCPeerConnection } from "../peer-connection";
import type {
  CandidateInitLike,
  NormalizedCandidateInit,
  RTCSessionDescription as SessionDescriptionType,
} from "../sdp";
import {
  appendRemoteCandidateToDescription,
  dataSectionMid,
  extractIceCandidatesFromDescription,
  firstIceParameters,
  hasDataMediaSection,
  isDataTransportCandidate,
  parseSdpMediaSections,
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
    const parsedDescription = parseSdpMediaSections(pc._remoteDescription?.sdp);
    if (!isDataTransportCandidate(parsedDescription, normalized)) {
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    if (shouldDeferRemoteCandidateUntilLocalAnswer(pc)) {
      queuePendingRemoteCandidatesForNative(pc, [normalized]);
    } else if (!isKnownRemoteCandidate(pc, nativeCandidate) && !remoteCandidateBudgetReached(pc)) {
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
  if (!isKnownRemoteCandidate(pc, candidate)) {
    pc._remoteIceCandidates.push(candidate);
  }
}

// A trickled copy of an SDP candidate may omit its index and username
// fragment. Keep distinct ICE generations and distinct media sections.
function isKnownRemoteCandidate(pc: RTCPeerConnection, candidate: CandidateInitLike) {
  return pc._remoteIceCandidates.some(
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
}

function addNativeRemoteCandidate(pc: RTCPeerConnection, candidate: CandidateInitLike) {
  // Native only knows the data section, under the mid it negotiated.
  const mid = pc._nativeDataMid() ?? dataSectionMid(pc._remoteDescription);
  pc._ensureNativePeerConnection().addRemoteCandidate({ ...candidate, sdpMid: mid });
  pc._remoteCandidatesForwardedToNative += 1;
}

function shouldDeferRemoteCandidateUntilLocalAnswer(pc: RTCPeerConnection) {
  return (
    pc._remoteDescription?.type === "offer" &&
    pc._signalingState === "have-remote-offer" &&
    !nativeUsesRemoteGeneration(pc, pc._remoteDescription)
  );
}

// Native ICE already runs with these credentials, so their candidates do not
// have to wait for an answer. A pending restart has not started yet.
function nativeUsesRemoteGeneration(
  pc: RTCPeerConnection,
  description: SessionDescriptionType | null,
) {
  if (
    pc._previousIceGeneration ||
    (!pc._provisionalAnswerApplied &&
      (!hasDataMediaSection(pc._currentLocalDescription) ||
        !hasDataMediaSection(pc._currentRemoteDescription)))
  ) {
    return false;
  }
  const credentials = pc._nativeRemoteIceCredentials;
  const parameters = firstIceParameters(description);
  return (
    credentials !== null &&
    parameters?.usernameFragment === credentials.iceUfrag &&
    parameters.password === credentials.icePwd
  );
}

// Native keeps its first description when an offer or answer renegotiates the
// same transport. Candidates that only the new description carries still count.
export function addRenegotiatedRemoteCandidates(
  pc: RTCPeerConnection,
  description: SessionDescriptionType,
) {
  if (pc._remoteTransportClosed || !nativeUsesRemoteGeneration(pc, description)) return;
  const parsed = parseSdpMediaSections(description.sdp);
  for (const candidate of extractIceCandidatesFromDescription(description)) {
    if (!isDataTransportCandidate(parsed, candidate) || isKnownRemoteCandidate(pc, candidate)) {
      continue;
    }
    if (remoteCandidateBudgetReached(pc)) return;
    addNativeRemoteCandidate(pc, candidate.toJSON());
    rememberRemoteIceCandidate(pc, candidate);
  }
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
  let failure: unknown;
  for (const candidate of candidates) {
    if (remoteCandidateBudgetReached(pc)) break;
    try {
      addNativeRemoteCandidate(pc, candidate.toJSON());
    } catch (error) {
      // The other candidates can still connect.
      failure ??= error;
    }
  }
  if (failure) throw mapNativeError(failure, "OperationError");
}
