"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { setImmediate: nextImmediate } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const { answerer } = require("./fixtures/transport-parity");

const { waitFor } = require("./fixtures/remote-datachannel");

async function gather(pc) {
  const types = [];
  pc.onicecandidate = ({ candidate }) => {
    if (candidate?.candidate) types.push(candidate.type);
  };
  await pc.setLocalDescription();
  while (pc.iceGatheringState !== "complete") await waitFor(pc, "icegatheringstatechange");
  return types;
}

for (const phase of ["constructor", "channel", "offer", "remote offer"]) {
  test(`relay policy at gathering after ${phase}`, { timeout: 15000 }, async (t) => {
    const relay = { iceTransportPolicy: "relay", iceServers: [] };
    const pc = new RTCPeerConnection(phase === "constructor" ? relay : {});
    t.after(() => pc.close());
    pc.createDataChannel("policy", { negotiated: true, id: 2 });
    if (phase === "offer") await pc.createOffer();
    if (phase === "remote offer") {
      const remote = answerer(t, true);
      await remote("start", { offerer: true, negotiated: true });
      await pc.setRemoteDescription(await remote("description", { delayed: false }));
    }
    if (phase !== "constructor") pc.setConfiguration(relay);
    const types = await gather(pc);
    assert.deepEqual(types, []);
    assert.equal(/^a=candidate:/m.test(pc.localDescription.sdp), false);
    assert.equal(/^a=candidate:/m.test(pc._native.localDescription().sdp), false);
    assert.equal(pc._native.selectedCandidatePair(), null);
  });
}

test("relay policy applies until gathering starts for a known remote candidate", {
  timeout: 15000,
}, async (t) => {
  const offerer = new RTCPeerConnection();
  t.after(() => offerer.close());
  offerer.createDataChannel("policy");
  assert.ok((await gather(offerer)).includes("host"));

  for (let step = 0; step < 4; step++) {
    const pc = new RTCPeerConnection();
    t.after(() => pc.close());
    const types = [];
    pc.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate) types.push(candidate.type);
    };
    await pc.setRemoteDescription(offerer.localDescription);
    const applied = pc.setLocalDescription();
    for (let i = 0; i < step; i++) await nextImmediate();
    pc.setConfiguration({ iceTransportPolicy: "relay" });
    await applied;
    while (pc.iceGatheringState !== "complete") await waitFor(pc, "icegatheringstatechange");
    // Gathering starts in the second task at the earliest.
    if (step < 2) assert.deepEqual(types, []);
  }
});

test("returning to all before gathering permits direct ICE", { timeout: 15000 }, async (t) => {
  const pc = new RTCPeerConnection({ iceTransportPolicy: "relay" });
  t.after(() => pc.close());
  pc.createDataChannel("all");
  await pc.createOffer();
  pc.setConfiguration({ iceTransportPolicy: "all" });
  const types = await gather(pc);
  assert.ok(types.includes("host"));
  assert.equal(/^a=candidate:.* typ host/m.test(pc.localDescription.sdp), true);
});

for (const trickle of [true, false]) {
  test(`relay-only answerer rejects direct checks from an independent process, trickle=${trickle}`, {
    timeout: 15000,
  }, async (t) => {
    const pc = new RTCPeerConnection();
    t.after(() => pc.close());
    const channel = pc.createDataChannel("relay", { negotiated: true, id: 2 });
    const direct = answerer(t, true);
    await direct("start", { offerer: true, negotiated: true });
    await pc.setRemoteDescription(await direct("description", { delayed: trickle }));
    pc.setConfiguration({ iceTransportPolicy: "relay", iceServers: [] });
    assert.deepEqual(await gather(pc), []);
    await direct("remote", pc.localDescription.toJSON());
    if (trickle)
      for (const candidate of await direct("candidates")) await pc.addIceCandidate(candidate);
    assert.ok(pc.sctp.transport.iceTransport.getRemoteCandidates().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.equal(pc.sctp.transport.iceTransport.getSelectedCandidatePair(), null);
    assert.equal(pc._native.selectedCandidatePair(), null);
    assert.equal(channel.readyState, "connecting");
    assert.equal(await direct("probe"), "InvalidStateError");
  });
}

test("unsupported ICE server transports report an error and leave the rest usable", async (t) => {
  const unsupported = ["stuns:127.0.0.1", "turns:127.0.0.1", "turn:127.0.0.1?transport=tcp"];
  const iceServers = [{ urls: unsupported, username: "user", credential: "secret" }];
  const peer = new RTCPeerConnection({ iceServers });
  t.after(() => peer.close());
  const errors = [];
  peer.addEventListener("icecandidateerror", (event) => errors.push(event));
  const gathered = new Promise((resolve) => {
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === "complete") resolve();
    };
  });
  peer.createDataChannel("servers");
  await peer.setLocalDescription();
  peer.setConfiguration({ iceServers });
  await gathered;

  assert.deepEqual(
    errors.map(({ url }) => url),
    unsupported,
  );
  for (const error of errors) {
    assert.equal(error.errorCode, 701);
    assert.match(error.errorText, /over (?:TCP|TLS) is not supported/);
  }
  assert.match(peer.localDescription.sdp, /typ host/);
  assert.deepEqual(peer.getConfiguration().iceServers[0].urls, unsupported);
});
