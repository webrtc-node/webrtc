"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

const { connectedPeers, exchange, negotiated, opened, ufrag } = require("./fixtures/peers");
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

test("candidates that arrive after end-of-candidates are still used", async (t) => {
  const pc = peer(t);
  const first = await offer(t);
  await pc.setRemoteDescription(first.initial);
  await pc.addIceCandidate(null);
  await pc.addIceCandidate(first.events[0]);
  const lines = pc.remoteDescription.sdp.trimEnd().split("\r\n");
  assert.deepEqual(lines.slice(-2), [`a=${first.events[0].candidate}`, "a=end-of-candidates"]);
  assert.equal(pc.sctp.transport.iceTransport.getRemoteCandidates().length, 1);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 1);
  const next = await offer(t);
  await pc.setRemoteDescription(next.initial);
  await pc.addIceCandidate(next.events[0]);
  assert.equal(pc._pendingRemoteCandidatesForNative.length, 1);
});

for (const marker of ["empty candidate", "null", "description"]) {
  test(`peers connect when candidates follow end-of-candidates (${marker})`, async (t) => {
    const answerer = peer(t);
    const { pc: offerer, channel, events, initial } = await offer(t);
    const answererEvents = [];
    answerer.onicecandidate = ({ candidate }) => answererEvents.push(candidate);
    const finish = ({ type, sdp }) =>
      marker === "description" ? { type, sdp: `${sdp}a=end-of-candidates\r\n` } : { type, sdp };
    const addLate = async (pc, candidates) => {
      if (marker === "null") await pc.addIceCandidate(null);
      if (marker === "empty candidate") await pc.addIceCandidate({ candidate: "", sdpMid: "0" });
      for (const candidate of candidates.filter((entry) => entry?.candidate))
        await pc.addIceCandidate(candidate);
      assert.match(pc.remoteDescription.sdp, /a=candidate:.*\r\na=end-of-candidates\r\n$/);
    };

    await answerer.setRemoteDescription(finish(initial));
    // These candidates wait for the local answer.
    await addLate(answerer, events);
    const answer = await answerer.createAnswer();
    await answerer.setLocalDescription(answer);
    while (answerer.iceGatheringState !== "complete")
      await waitFor(answerer, "icegatheringstatechange");
    await offerer.setRemoteDescription(finish(answer));
    await addLate(offerer, answererEvents);
    if (channel.readyState !== "open") await waitFor(channel, "open");
    for (const pc of [offerer, answerer]) {
      while (pc.iceConnectionState !== "completed") await waitFor(pc, "iceconnectionstatechange");
    }
  });
}

test("late candidates alone let a peer connect", async (t) => {
  for (const late of ["offerer", "answerer"]) {
    const answerer = peer(t);
    const { pc: offerer, channel, events, initial } = await offer(t);
    const answererEvents = [];
    answerer.onicecandidate = ({ candidate }) => answererEvents.push(candidate);
    await answerer.setRemoteDescription(initial);
    const answer = await answerer.createAnswer();
    await answerer.setLocalDescription(answer);
    while (answerer.iceGatheringState !== "complete")
      await waitFor(answerer, "icegatheringstatechange");
    await offerer.setRemoteDescription(answer);
    // Only one side learns a candidate, long after both markers.
    await offerer.addIceCandidate(null);
    await answerer.addIceCandidate(null);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.notEqual(offerer.iceConnectionState, "failed");
    if (late === "offerer") await offerer.addIceCandidate(answererEvents[0]);
    else await answerer.addIceCandidate(events[0]);
    if (channel.readyState !== "open") await waitFor(channel, "open");
  }
});

test("a marker for an older generation does not end the current one", async (t) => {
  const pc = peer(t);
  const first = await offer(t);
  const next = await offer(t);
  await pc.setRemoteDescription(first.initial);
  await pc.setRemoteDescription(next.initial);
  await assert.rejects(pc.addIceCandidate(first.events.at(-2)), { name: "OperationError" });
  assert.doesNotMatch(pc.remoteDescription.sdp, /a=end-of-candidates/);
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

test("candidates of the negotiated generation are accepted while a restart is pending", async (t) => {
  const peers = connectedPeers(t);
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  const [local, remote] = peers;
  const previous = ufrag(remote.localDescription);
  remote.restartIce();
  await local.setRemoteDescription(await remote.createOffer());

  const candidate = "candidate:1 1 udp 1 192.0.2.1 9 typ host";
  await local.addIceCandidate({ candidate, sdpMid: "0", usernameFragment: previous });
  assert.match(local.currentRemoteDescription.sdp, /192\.0\.2\.1/);
  assert.doesNotMatch(local.pendingRemoteDescription.sdp, /192\.0\.2\.1/);
  await assert.rejects(
    local.addIceCandidate({ candidate, sdpMid: "0", usernameFragment: "unknown" }),
    { name: "OperationError" },
  );
});
