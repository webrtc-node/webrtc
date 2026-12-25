"use strict";

const test = require("node:test");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  gathered,
  negotiated,
  opened,
} = require("./fixtures/peers");

test("a channel opened while an ICE restart is rolled back delivers its messages", {
  timeout: 15_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const first = negotiated(peers);
  await exchange(local, remote);
  await opened(first);
  await Promise.all(peers.map(gathered));

  local.restartIce();
  await local.setLocalDescription();
  const second = negotiated(peers, 1);
  await local.setLocalDescription({ type: "rollback" });
  await opened(second);
  await exchangeMessages(second);
  await exchangeMessages(first);
});
