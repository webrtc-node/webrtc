"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

const { waitFor } = require("./fixtures/remote-datachannel");

function peer(t) {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  return pc;
}

async function offer(t) {
  const pc = peer(t);
  const events = [];
  const channel = pc.createDataChannel("generation", { negotiated: true, id: 2 });
  pc.onicecandidate = ({ candidate }) => events.push(candidate);
  const initial = await pc.createOffer();
  await pc.setLocalDescription(initial);
  while (pc.iceGatheringState !== "complete") await waitFor(pc, "icegatheringstatechange");
  return { pc, channel, events, initial };
}

test("a replacement offer retires the previous native candidate queue", {
  timeout: 15000,
}, async (t) => {
  const pc = peer(t);
  const first = await offer(t);
  const next = await offer(t);
  await pc.setRemoteDescription(first.initial);
  await pc.addIceCandidate(first.events[0]);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 1);
  await pc.setRemoteDescription(next.initial);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 0);
  assert.deepEqual(pc.sctp.transport.iceTransport.getRemoteCandidates(), []);
  const generation = pc.sctp.transport.iceTransport.getRemoteParameters().usernameFragment;
  assert.equal(pc._native.remoteDescription().sdp.includes(`a=ice-ufrag:${generation}`), true);
  await assert.rejects(pc.addIceCandidate(first.events[0]), { name: "OperationError" });
  const incoming = pc.createDataChannel("generation", { negotiated: true, id: 2 });
  const received = waitFor(incoming, "message");
  next.channel.onopen = () => next.channel.send("new offer");
  await pc.addIceCandidate(next.events[0]);
  await pc.setLocalDescription();
  await next.pc.setRemoteDescription(pc.localDescription);
  assert.equal((await received).data, "new offer");
});

test("rolling back an initial offer retires its ICE state", async (t) => {
  const pc = peer(t);
  const first = await offer(t);
  await pc.setRemoteDescription(first.initial);
  await pc.addIceCandidate(first.events[0]);
  await pc.setRemoteDescription({ type: "rollback" });
  assert.equal(pc.remoteDescription, null);
  assert.equal(pc.canTrickleIceCandidates, null);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 0);
  assert.equal(pc._native.remoteDescription(), null);
  const next = await offer(t);
  await pc.setRemoteDescription(next.initial);
  assert.deepEqual(pc.sctp.transport.iceTransport.getRemoteCandidates(), []);
});

test("native nomination waits for remote end-of-candidates before ICE completion", async (t) => {
  const a = await offer(t);
  const b = peer(t);
  b.createDataChannel("generation", { negotiated: true, id: 2 });
  await b.setRemoteDescription(a.initial);
  assert.equal(b.canTrickleIceCandidates, true);
  await b.setLocalDescription();
  while (b.iceGatheringState !== "complete") await waitFor(b, "icegatheringstatechange");
  const ice = b.sctp.transport.iceTransport;
  const events = [];
  ice.onstatechange = () => events.push(["transport", ice.state]);
  b.oniceconnectionstatechange = () => events.push(["peer", b.iceConnectionState]);
  const handle = b._handleNativeEvent;
  const nominated = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No completion from native ICE")), 10000);
    t.after(() => clearTimeout(timeout));
    b._handleNativeEvent = function (event) {
      const deferred = this._shouldDeferIceEvent(event);
      handle.call(this, event);
      if (!deferred && event.type === "iceconnectionstatechange" && event.state === "completed") {
        clearTimeout(timeout);
        this._handleNativeEvent = handle;
        resolve();
      }
    };
  });
  const open = waitFor(a.channel, "open");
  await a.pc.setRemoteDescription(b.localDescription.toJSON());
  for (const candidate of a.events) {
    if (candidate?.candidate) await b.addIceCandidate(candidate.toJSON());
  }
  await Promise.all([open, nominated]);
  assert.equal(b.iceConnectionState, "connected");
  assert.equal(ice.state, "connected");
  assert.ok(ice.getSelectedCandidatePair());
  const completed = waitFor(b, "iceconnectionstatechange");
  await b.addIceCandidate(null);
  await completed;
  assert.equal(b.iceConnectionState, "completed");
  await b.addIceCandidate(null);
  assert.deepEqual(
    events.filter(([, state]) => state === "completed"),
    [
      ["transport", "completed"],
      ["peer", "completed"],
    ],
  );
});

test("end-of-candidates applies to the addressed generation", async (t) => {
  const pc = peer(t);
  const first = await offer(t);
  await pc.setRemoteDescription(first.initial);
  await pc.addIceCandidate(null);
  const finished = pc.remoteDescription.sdp;
  await pc.addIceCandidate(first.events[0]);
  assert.equal(pc.remoteDescription.sdp, finished);
  assert.deepEqual(pc.sctp.transport.iceTransport.getRemoteCandidates(), []);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 0);
  const next = await offer(t);
  await pc.setRemoteDescription(next.initial);
  await pc.addIceCandidate(next.events[0]);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 1);
});

test("the local SDP only exposes candidates in their gathering tasks", async (t) => {
  const a = peer(t);
  const b = peer(t);
  a.createDataChannel("trickle");
  for (const pc of [a, b]) {
    const events = [];
    pc.onicecandidate = ({ candidate }) => {
      events.push(candidate === null ? "global" : candidate.candidate ? "candidate" : "end");
    };
    await pc.setLocalDescription();
    const initial = pc.localDescription.toJSON();
    assert.deepEqual(events, []);
    assert.equal(/^a=(candidate:|end-of-candidates)/m.test(initial.sdp), false);
    const ice = pc.sctp.transport.iceTransport;
    ice.ongatheringstatechange = () => {
      if (ice.gatheringState === "complete") events.push("transport");
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") events.push("peer");
    };
    while (pc.iceGatheringState !== "complete") await waitFor(pc, "icegatheringstatechange");
    assert.equal(events[0], "candidate");
    assert.deepEqual(events.slice(-4), ["end", "transport", "peer", "global"]);
    assert.ok(/^a=candidate:/m.test(pc.localDescription.sdp));
    if (pc === a) await b.setRemoteDescription(initial);
  }
});

test("local candidates identify the media section and generation before final null", async (t) => {
  const { pc, events } = await offer(t);
  const { usernameFragment } = pc.sctp.transport.iceTransport.getLocalParameters();
  assert.ok(events[0].candidate);
  assert.equal(events.at(-1), null);
  assert.equal(events.at(-2).candidate, "");
  assert.equal(events.filter((c) => c?.candidate === "").length, 1);
  for (const candidate of events.slice(0, -1)) {
    assert.equal(candidate.sdpMLineIndex, 0);
    assert.equal(candidate.sdpMid, "0");
    assert.equal(candidate.usernameFragment, usernameFragment);
  }
});
