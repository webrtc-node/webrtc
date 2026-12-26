"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

function peer(t) {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  return pc;
}

function trickle(from, to) {
  from.onicecandidate = ({ candidate }) => {
    if (candidate) to.addIceCandidate(candidate).catch(() => {});
  };
}

// Connects both peers without a final answer.
async function connectProvisionally(t) {
  const [offerer, answerer] = [peer(t), peer(t)];
  trickle(offerer, answerer);
  trickle(answerer, offerer);
  const channel = offerer.createDataChannel("early");
  const incoming = once(answerer, "datachannel");
  const opened = once(channel, "open");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription({ type: "pranswer" });
  await offerer.setRemoteDescription(answerer.localDescription);
  await opened;
  const [{ channel: remote }] = await incoming;
  return { offerer, answerer, channel, remote };
}

async function exchange(channel, remote) {
  for (const [from, to] of [
    [channel, remote],
    [remote, channel],
  ]) {
    const message = once(to, "message");
    from.send("data");
    assert.equal((await message)[0].data, "data");
  }
}

test("a provisional answer connects the peers", { timeout: 30000 }, async (t) => {
  const { offerer, answerer, channel, remote } = await connectProvisionally(t);
  await exchange(channel, remote);
  assert.equal(offerer.signalingState, "have-remote-pranswer");
  assert.equal(answerer.signalingState, "have-local-pranswer");
  assert.equal(offerer.sctp.state, "connected");
  assert.equal(answerer.sctp.state, "connected");
  assert.equal(offerer.connectionState, "connected");
  assert.equal(offerer.currentLocalDescription, null);
  assert.equal(offerer.currentRemoteDescription, null);
  assert.equal(answerer.currentLocalDescription, null);
  assert.equal(answerer.currentRemoteDescription, null);
  assert.equal(offerer.sctp.transport.iceTransport.role, "controlling");
  assert.equal(answerer.sctp.transport.iceTransport.role, "controlled");

  // The final answer keeps the connection.
  const changes = [];
  offerer.onsignalingstatechange = () => changes.push(offerer.signalingState);
  answerer.onsignalingstatechange = () => changes.push(answerer.signalingState);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription);
  assert.deepEqual(changes, ["stable", "stable"]);
  for (const pc of [offerer, answerer]) {
    assert.equal(pc.pendingLocalDescription, null);
    assert.equal(pc.pendingRemoteDescription, null);
    assert.equal(pc.connectionState, "connected");
  }
  assert.equal(offerer.currentRemoteDescription.type, "answer");
  assert.equal(answerer.currentLocalDescription.type, "answer");
  assert.match(answerer.currentLocalDescription.sdp, /a=candidate:/);
  await exchange(channel, remote);

  // Later negotiations work in both directions, with an ICE restart too.
  for (const [from, to] of [
    [offerer, answerer],
    [answerer, offerer],
  ]) {
    from.restartIce();
    await from.setLocalDescription();
    await to.setRemoteDescription(from.localDescription);
    await to.setLocalDescription({ type: "pranswer" });
    await from.setRemoteDescription(to.localDescription);
    await to.setLocalDescription();
    await from.setRemoteDescription(to.localDescription);
    assert.equal(from.signalingState, "stable");
    await exchange(channel, remote);
  }
});

test("provisional answers can repeat and cannot be rolled back", { timeout: 30000 }, async (t) => {
  const { offerer, answerer, channel, remote } = await connectProvisionally(t);
  await answerer.setLocalDescription({ type: "pranswer" });
  await offerer.setRemoteDescription(answerer.localDescription);
  const invalidState = { name: "InvalidStateError" };
  const { sdp } = offerer.localDescription;
  for (const pc of [offerer, answerer]) {
    await assert.rejects(pc.setLocalDescription({ type: "rollback" }), invalidState);
    await assert.rejects(pc.setRemoteDescription({ type: "rollback" }), invalidState);
    await assert.rejects(pc.setRemoteDescription({ type: "offer", sdp }), invalidState);
  }
  assert.equal(offerer.signalingState, "have-remote-pranswer");
  assert.equal(answerer.signalingState, "have-local-pranswer");
  await exchange(channel, remote);
});

test("the final answer comes from the same peer", { timeout: 30000 }, async (t) => {
  const { offerer, answerer, channel, remote } = await connectProvisionally(t);
  const other = peer(t);
  await other.setRemoteDescription(offerer.localDescription);
  await other.setLocalDescription();
  for (const type of ["pranswer", "answer"]) {
    const description = { type, sdp: other.localDescription.sdp };
    await assert.rejects(offerer.setRemoteDescription(description), { name: "InvalidAccessError" });
  }
  assert.equal(offerer.signalingState, "have-remote-pranswer");
  await exchange(channel, remote);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  assert.equal(offerer.signalingState, "stable");
  await exchange(channel, remote);
});

test("a local offer waits for the final answer", { timeout: 30000 }, async (t) => {
  const { offerer, answerer, channel, remote } = await connectProvisionally(t);
  const invalidState = { name: "InvalidStateError" };
  await assert.rejects(offerer.setLocalDescription(), invalidState);
  await assert.rejects(offerer.setLocalDescription({ type: "offer" }), invalidState);
  assert.equal(offerer.signalingState, "have-remote-pranswer");
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await offerer.setLocalDescription();
  assert.equal(offerer.signalingState, "have-local-offer");
  await exchange(channel, remote);
});
