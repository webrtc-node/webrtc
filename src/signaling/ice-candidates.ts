import { MAX_REMOTE_ICE_CANDIDATES } from "../constants";
import { makeDOMException, mapNativeError } from "../errors";
import type { RTCPeerConnection } from "../peer-connection";
import type {
  CandidateInitLike,
  NormalizedCandidateInit,
  RTCIceCandidate,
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
  resolveRemoteCandidate,
  sameCandidate,
} from "../sdp";
import { nextTask } from "../timing";
import { refreshCurrentOrPendingRemoteDescription } from "./descriptions";

export async function addIceCandidate(pc: RTCPeerConnection, normalized: NormalizedCandidateInit) {
  if (!pc._remoteDescription) {
    throw makeDOMException("Remote description is not set", "InvalidStateError");
  }
  try {
    await nextTask();
    if (pc._closed) return new Promise<never>(() => {});
    if (isForReplacedGeneration(pc, normalized)) {
      addCandidateToCurrentDescription(pc, normalized);
      return;
    }
    const remoteDescription = appendRemoteCandidateToDescription(pc._remoteDescription, normalized);
    if (normalized.candidate === "") {
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    const parsedDescription = parseSdpMediaSections(pc._remoteDescription?.sdp);
    if (
      !hasDataMediaSection(pc._remoteDescription) ||
      !isDataTransportCandidate(parsedDescription, normalized)
    ) {
      refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
      return;
    }
    const accepted = resolveRemoteCandidate(parsedDescription, normalized);
    if (shouldDeferRemoteCandidateUntilLocalAnswer(pc)) {
      queuePendingRemoteCandidatesForNative(pc, [accepted]);
    } else if (!isKnownRemoteCandidate(pc, accepted) && !remoteCandidateBudgetReached(pc)) {
      addNativeRemoteCandidate(pc, accepted);
    }
    rememberRemoteIceCandidate(pc, accepted);
    pc._iceTransport()?._rememberSignaledAddress(accepted);
    refreshCurrentOrPendingRemoteDescription(pc, remoteDescription);
  } catch (error) {
    throw mapNativeError(error, "OperationError");
  }
}

// While a remote restart is pending, candidates of the negotiated generation can still arrive.
function isForReplacedGeneration(pc: RTCPeerConnection, { usernameFragment }: CandidateInitLike) {
  const uses = (description: SessionDescriptionType | null) =>
    parseSdpMediaSections(description?.sdp).mediaSections.some(
      ({ iceUfrag }) => iceUfrag === usernameFragment,
    );
  return (
    usernameFragment !== null &&
    pc._pendingRemoteDescription !== null &&
    !uses(pc._pendingRemoteDescription) &&
    uses(pc._currentRemoteDescription)
  );
}

function addCandidateToCurrentDescription(pc: RTCPeerConnection, candidate: CandidateInitLike) {
  const description = pc._currentRemoteDescription;
  pc._currentRemoteDescription = appendRemoteCandidateToDescription(description, candidate);
  const parsed = parseSdpMediaSections(description?.sdp);
  if (
    candidate.candidate === "" ||
    !isDataTransportCandidate(parsed, candidate) ||
    !nativeUsesRemoteGeneration(pc, description)
  ) {
    return;
  }
  const accepted = resolveRemoteCandidate(parsed, candidate);
  if (isKnownRemoteCandidate(pc, accepted) || remoteCandidateBudgetReached(pc)) return;
  addNativeRemoteCandidate(pc, accepted);
  rememberRemoteIceCandidate(pc, accepted);
  pc._iceTransport()?._rememberSignaledAddress(accepted);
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

// Every section of the data transport reaches the same ICE agent, so only the ICE
// generation tells equal candidates apart.
function sameRemoteCandidate(left: CandidateInitLike, right: CandidateInitLike) {
  return left.candidate === right.candidate && left.usernameFragment === right.usernameFragment;
}

function isKnownRemoteCandidate(pc: RTCPeerConnection, candidate: CandidateInitLike) {
  return pc._remoteIceCandidates.some((entry) => sameRemoteCandidate(entry, candidate));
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
  if (pc._previousIceGeneration || (!pc._provisionalAnswerApplied && !pc._isDataNegotiated())) {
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
    if (
      !isKnownRemoteCandidate(pc, candidate) &&
      !pc._pendingRemoteCandidatesForNative.some((entry) => sameRemoteCandidate(entry, candidate))
    ) {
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
