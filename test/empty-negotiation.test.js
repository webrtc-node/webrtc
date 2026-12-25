"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { connectedPeers, exchange, gathered, negotiated, opened } = require("./fixtures/peers");

test("repeating an offer without data channels reports the signaling state once", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const states = [];
  peer.addEventListener("signalingstatechange", () => states.push(peer.signalingState));
  await peer.setLocalDescription();
  await peer.setLocalDescription();
  assert.deepEqual(states, ["have-local-offer"]);
});

for (const kind of ["rollback", "remote offer"]) {
  test(`a ${kind} resets gathering after an exchange without data channels`, {
    timeout: 15_000,
  }, async (t) => {
    const peers = connectedPeers(t);
    const [local, remote] = peers;
    await exchange(local, remote);
    const channels = negotiated(peers);
    await local.setLocalDescription();
    await gathered(local);
    const states = [];
    local.addEventListener("icegatheringstatechange", () => states.push(local.iceGatheringState));

    if (kind === "rollback") {
      await local.setLocalDescription({ type: "rollback" });
      assert.deepEqual(states, ["new"]);
      await exchange(local, remote);
    } else {
      await remote.setLocalDescription();
      await local.setRemoteDescription(remote.localDescription);
      assert.deepEqual(states, ["new"]);
      await local.setLocalDescription();
      await remote.setRemoteDescription(local.localDescription);
    }
    await opened(channels);
  });
}

test("rolling back an offer without data channels that replaced one with them gathers again", {
  timeout: 15_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const empty = await local.createOffer();
  const channels = negotiated(peers);
  await local.setLocalDescription();
  await gathered(local);
  await local.setLocalDescription(empty);
  await local.setLocalDescription({ type: "rollback" });
  assert.equal(local.iceGatheringState, "new");
  await exchange(local, remote);
  await Promise.all([gathered(local), opened(channels)]);
});
