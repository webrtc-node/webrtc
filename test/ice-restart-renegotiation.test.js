"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  gathered,
  negotiated,
  opened,
  ufrag,
} = require("./fixtures/peers");

async function connect(t) {
  const peers = connectedPeers(t);
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  await Promise.all(peers.map(gathered));
  return { peers, channels };
}

// Both descriptions name the generation that carries the connection.
async function usesSignaledGeneration([local, remote]) {
  const ice = local.sctp.transport.iceTransport;
  const signaled = [ufrag(local.localDescription), ufrag(local.remoteDescription)];
  assert.equal(signaled[0], ufrag(remote.remoteDescription));
  assert.equal(signaled[1], ufrag(remote.localDescription));
  const selected = () => {
    const pair = ice.getSelectedCandidatePair();
    return [pair?.local.usernameFragment, pair?.remote.usernameFragment];
  };
  while (selected().join() !== signaled.join())
    await new Promise((resolve) =>
      ice.addEventListener("selectedcandidatepairchange", resolve, { once: true }),
    );
}

test("an answer that ignores an ICE restart leaves the old generation in the description", {
  timeout: 15_000,
}, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  const before = ufrag(local.localDescription);
  local.restartIce();
  await local.setLocalDescription();
  assert.notEqual(ufrag(local.localDescription), before);
  await local.setRemoteDescription(remote.localDescription);
  assert.equal(ufrag(local.localDescription), before);
  assert.match(local.localDescription.sdp, /^a=candidate:/m);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

test("a second offer with an ICE restart replaces the first", { timeout: 15_000 }, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  local.restartIce();
  await local.setLocalDescription();
  local.restartIce();
  await exchange(local, remote);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

test("ICE restarts after a replaced offer", { timeout: 15_000 }, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  local.createDataChannel("one");
  await local.setLocalDescription();
  local.createDataChannel("two");
  await exchange(local, remote);
  remote.restartIce();
  await exchange(remote, local);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

for (const both of [false, true]) {
  test(`a remote ${both ? "restart" : "offer"} replaces a local ICE restart`, {
    timeout: 15_000,
  }, async (t) => {
    const { peers, channels } = await connect(t);
    const [local, remote] = peers;
    local.restartIce();
    if (both) remote.restartIce();
    await Promise.all(peers.map((peer) => peer.setLocalDescription()));
    await local.setRemoteDescription(remote.localDescription);
    await local.setLocalDescription();
    await remote.setRemoteDescription(local.localDescription);
    await usesSignaledGeneration(peers);
    // The restart that was rolled back is still wanted.
    await exchange(local, remote);
    await usesSignaledGeneration(peers);
    await exchangeMessages(channels);
  });
}
