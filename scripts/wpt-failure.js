"use strict";

// Capture state before cleanup closes the peers. Never serialize a candidate,
// address, SDP, credentials, channel labels or message contents.
function describePeerStates(peers) {
  const states = [];
  for (const pc of peers) {
    if (states.length === 4) break;
    try {
      const native = pc._native;
      const fields = [
        `connection=${pc.connectionState}`,
        `ice=${pc.iceConnectionState}`,
        `gathering=${pc.iceGatheringState}`,
        `signaling=${pc.signalingState}`,
        `sctp=${pc.sctp?.state ?? "none"}`,
        `candidates=${pc._localIceCandidates.length}/${pc._remoteIceCandidates.length}`,
      ];
      if (native) {
        try {
          fields.push(`nativeIce=${native.iceConnectionState}`);
          fields.push(`selectedPair=${Boolean(native.selectedCandidatePair())}`);
        } catch {
          fields.push("native=unavailable");
        }
      }
      states.push(fields.join(" "));
    } catch {
      states.push("state unavailable");
    }
  }
  return states.map((state, i) => `peer ${i + 1} [${state}]`).join(" ");
}

module.exports = { describePeerStates };
