"use strict";

// Connects several peers to another process, kills that process, and then ends
// without closing them. Nothing here may call process.exit().
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../..");

const PEER_COUNT = 4;

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

async function answerOffers() {
  const peers = [];
  process.on("message", async (offers) => {
    const answers = offers.map(async (offer) => {
      const peer = new RTCPeerConnection();
      peers.push(peer);
      await peer.setRemoteDescription(offer);
      return describe(peer);
    });
    process.send(await Promise.all(answers));
  });
}

async function run() {
  const remote = fork(__filename, ["remote"], { windowsHide: true });
  const peers = Array.from({ length: PEER_COUNT }, () => new RTCPeerConnection());
  const opened = peers.map((peer) => once(peer.createDataChannel("vanished"), "open"));
  remote.send(await Promise.all(peers.map(describe)));
  const [answers] = await once(remote, "message");
  await Promise.all(peers.map((peer, index) => peer.setRemoteDescription(answers[index])));
  await Promise.all(opened);

  remote.kill("SIGKILL");
  await once(remote, "exit");
  // An open connection keeps the process alive. End it as if nothing else did.
  for (const peer of peers) peer._eventLoopHold?.release();
  process.send({ connected: peers.length });
  process.disconnect();
}

if (process.argv[2] === "remote") answerOffers();
else run();
