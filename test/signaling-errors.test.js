"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection, nonstandard } = require("..");

function createPair(t) {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  return peers;
}

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

test("descriptions that do not fit the signaling state are rejected without effect", async (t) => {
  const [caller, callee] = createPair(t);
  caller.createDataChannel("states");
  const invalid = { name: "InvalidStateError" };
  const offer = await caller.createOffer();
  for (const type of ["answer", "pranswer"]) {
    await assert.rejects(caller.setLocalDescription({ type, sdp: "" }), invalid);
    await assert.rejects(caller.setRemoteDescription({ type, sdp: offer.sdp }), invalid);
  }
  for (const method of ["setLocalDescription", "setRemoteDescription"]) {
    await assert.rejects(caller[method]({ type: "rollback" }), invalid);
  }
  await assert.rejects(caller.createAnswer(), invalid);
  assert.equal(caller.signalingState, "stable");

  await caller.setLocalDescription(offer);
  await assert.rejects(caller.setLocalDescription({ type: "answer", sdp: "" }), invalid);
  assert.equal(caller.signalingState, "have-local-offer");

  await callee.setRemoteDescription(offer);
  await assert.rejects(callee.createOffer(), invalid);
  await assert.rejects(callee.setLocalDescription({ type: "offer", sdp: "" }), invalid);
  await assert.rejects(callee.setRemoteDescription({ type: "answer", sdp: offer.sdp }), invalid);
  assert.equal(callee.signalingState, "have-remote-offer");

  // The rejected calls leave a negotiation that still completes.
  const opened = new Promise((resolve) => {
    callee.ondatachannel = resolve;
  });
  caller.onicecandidate = ({ candidate }) => callee.addIceCandidate(candidate);
  callee.onicecandidate = ({ candidate }) => caller.addIceCandidate(candidate);
  await callee.setLocalDescription();
  await caller.setRemoteDescription(callee.localDescription);
  await opened;
});

test("only the last created answer can be applied", async (t) => {
  const [caller, callee] = createPair(t);
  caller.createDataChannel("modified");
  await callee.setRemoteDescription(await caller.createOffer());
  const { sdp } = await callee.createAnswer();
  for (const type of ["answer", "pranswer"]) {
    await assert.rejects(callee.setLocalDescription({ type, sdp: `${sdp}a=changed\r\n` }), {
      name: "InvalidModificationError",
    });
  }
  assert.equal(callee.signalingState, "have-remote-offer");
  await callee.setLocalDescription({ type: "answer", sdp });
  assert.equal(callee.signalingState, "stable");
});

test("peers connect after a provisional answer on both sides", { timeout: 30000 }, async (t) => {
  const [caller, callee] = createPair(t);
  const channel = caller.createDataChannel("provisional");
  const opened = once(channel, "open");
  const states = [];
  caller.onsignalingstatechange = () => states.push(caller.signalingState);
  await callee.setRemoteDescription(await describe(caller));
  await callee.setLocalDescription({ type: "pranswer", sdp: "" });
  assert.equal(callee.signalingState, "have-local-pranswer");
  assert.equal(callee.localDescription.type, "pranswer");
  await caller.setRemoteDescription(callee.localDescription);
  assert.equal(caller.signalingState, "have-remote-pranswer");
  assert.equal(caller.pendingRemoteDescription.type, "pranswer");
  assert.equal(caller.currentRemoteDescription, null);

  await caller.setRemoteDescription(await describe(callee));
  assert.equal(caller.signalingState, "stable");
  assert.equal(caller.currentRemoteDescription.type, "answer");
  assert.equal(caller.pendingRemoteDescription, null);
  await opened;
  assert.deepEqual(states, ["have-local-offer", "have-remote-pranswer", "stable"]);
});

test("candidates for an unknown section or ICE generation are rejected", async (t) => {
  const [caller, callee] = createPair(t);
  caller.createDataChannel("candidates");
  await callee.setRemoteDescription(await caller.createOffer());
  const candidate = "candidate:1 1 udp 2113929471 127.0.0.1 12345 typ host";
  for (const target of [
    { sdpMid: "unknown" },
    { sdpMLineIndex: 1 },
    { sdpMid: "0", usernameFragment: "unknown" },
  ]) {
    await assert.rejects(callee.addIceCandidate({ candidate, ...target }), {
      name: "OperationError",
    });
  }
  await assert.rejects(callee.addIceCandidate({ candidate }), TypeError);
  assert.doesNotMatch(callee.remoteDescription.sdp, /12345/);
  await callee.addIceCandidate({ candidate, sdpMLineIndex: 0 });
  assert.match(callee.remoteDescription.sdp, /12345/);
});

test("invalid ICE servers are rejected", () => {
  const url = "turn:turn.example.org";
  for (const [name, server] of [
    ["SyntaxError", { urls: [] }],
    ["SyntaxError", { urls: "http://example.org" }],
    ["SyntaxError", { urls: "stun:" }],
    ["SyntaxError", { urls: "stun://stun.example.org" }],
    ["InvalidAccessError", { urls: url }],
    ["InvalidAccessError", { urls: url, username: "user" }],
    ["InvalidAccessError", { urls: url, username: "user", credential: "" }],
    ["InvalidAccessError", { urls: url, username: "x".repeat(510), credential: "secret" }],
  ]) {
    assert.throws(() => new RTCPeerConnection({ iceServers: [server] }), { name });
  }
});

test("a message above the negotiated size is refused and the channel stays usable", {
  timeout: 30000,
}, async (t) => {
  const [caller, callee] = createPair(t);
  nonstandard.configurePeerConnection(callee, { maxMessageSize: 1000 });
  const channel = caller.createDataChannel("size");
  const opened = once(channel, "open");
  const received = new Promise((resolve) => {
    callee.ondatachannel = ({ channel: remote }) => {
      remote.binaryType = "arraybuffer";
      remote.onmessage = ({ data }) => resolve(data.byteLength ?? data.length);
    };
  });
  await callee.setRemoteDescription(await describe(caller));
  await caller.setRemoteDescription(await describe(callee));
  await opened;
  assert.equal(caller.sctp.maxMessageSize, 1000);
  // The limit counts UTF-8 bytes, not UTF-16 units.
  for (const data of [new Uint8Array(1001), "é".repeat(501), new Blob(["x".repeat(1001)])]) {
    assert.throws(() => channel.send(data), TypeError);
  }
  assert.equal(channel.bufferedAmount, 0);
  channel.send(new Uint8Array(1000));
  assert.equal(await received, 1000);
});
