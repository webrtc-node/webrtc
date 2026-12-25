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
} = require("./fixtures/peers");

test("peers connect when ICE restarts after an exchange without data channels", {
  timeout: 15_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  await exchange(local, remote);
  const channels = negotiated(peers);
  await local.setLocalDescription();
  await gathered(local);
  local.restartIce();
  await exchange(local, remote);
  await opened(channels);
  await exchangeMessages(channels);
});

test("ICE reports its checks when it restarts before the first connection", {
  timeout: 15_000,
}, async (t) => {
  for (let round = 0; round < 10; round++) {
    const peers = connectedPeers(t);
    const [local, remote] = peers;
    const states = peers.map((peer) => {
      const seen = [];
      peer.addEventListener("iceconnectionstatechange", () => seen.push(peer.iceConnectionState));
      return seen;
    });
    const channels = negotiated(peers);
    await exchange(local, remote);
    local.restartIce();
    await exchange(local, remote);
    await opened(channels);
    for (const seen of states) assert.deepEqual(seen.slice(0, 2), ["checking", "connected"]);
    for (const peer of peers) peer.close();
  }
});
