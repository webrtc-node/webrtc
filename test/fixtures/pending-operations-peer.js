"use strict";

// The remote peer of test/open-order.test.js. It runs in a worker, so signaling in
// the test's thread does not hold back its events.
const { once } = require("node:events");
const { parentPort, workerData } = require("node:worker_threads");
const { RTCPeerConnection } = require("../..");

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

async function run() {
  const peer = new RTCPeerConnection();
  if (workerData.offer) {
    const channel = peer.createDataChannel("order");
    channel.onopen = () => channel.send("first");
    parentPort.postMessage(await describe(peer));
    const [answer] = await once(parentPort, "message");
    await peer.setRemoteDescription(answer);
  } else {
    peer.ondatachannel = ({ channel }) => channel.send("first");
    const [offer] = await once(parentPort, "message");
    await peer.setRemoteDescription(offer);
    parentPort.postMessage(await describe(peer));
  }
}

// The listener keeps the worker, and so the connection, alive until the test ends.
parentPort.on("message", () => {});
run();
