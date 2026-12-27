"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

test("connects when some candidates of the peer cannot be reached", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  const states = [];
  offerer.onconnectionstatechange = () => states.push(offerer.connectionState);
  // The usable candidates wait until the system has reported the others as unreachable.
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const forward = (peer) => async (event) => {
    const { candidate } = event;
    await released;
    if (peer.signalingState !== "closed") await peer.addIceCandidate(candidate);
  };
  offerer.onicecandidate = forward(answerer);
  answerer.onicecandidate = forward(offerer);

  const channel = offerer.createDataChannel("unreachable");
  const opened = once(channel, "open");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(withoutCandidates(offerer.localDescription));
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(withoutCandidates(answerer.localDescription));
  // Addresses for documentation, and one in a range that no system can send to.
  for (const [index, address] of ["2001:db8::1", "240.0.0.1", "fd00:db8::1"].entries()) {
    await offerer.addIceCandidate({
      candidate: `candidate:${index + 1} 1 UDP ${2130706431 - index} ${address} 50000 typ host`,
      sdpMid: "0",
    });
  }
  await delay(1000);
  release();
  await opened;
  assert(!states.includes("failed"), states.join(", "));
});

function withoutCandidates({ type, sdp }) {
  return { type, sdp: sdp.replace(/^a=(candidate:.*|end-of-candidates)\r\n/gm, "") };
}
