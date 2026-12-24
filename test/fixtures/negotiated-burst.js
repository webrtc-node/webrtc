"use strict";

// Another process sends a burst on many negotiated channels as soon as they open.
// Messages can then arrive before the local side of a channel has opened.
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../..");

const PEER_COUNT = 60;
const MESSAGE_COUNT = 3000;

function createPeer(onOpen, onMessage) {
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("burst", { negotiated: true, id: 0 });
  channel.onopen = () => onOpen(channel);
  channel.onmessage = onMessage;
  return peer;
}

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

function sendBurst(channel) {
  for (let index = 0; index < MESSAGE_COUNT; index++) channel.send("x");
}

async function runRemote() {
  const peers = Array.from({ length: PEER_COUNT }, () => createPeer(sendBurst, () => {}));
  process.on("message", async (offers) => {
    const answers = peers.map(async (peer, index) => {
      await peer.setRemoteDescription(offers[index]);
      return describe(peer);
    });
    process.send(await Promise.all(answers));
  });
}

async function run() {
  const remote = fork(__filename, ["remote"], { windowsHide: true });
  let received = 0;
  await new Promise((resolve) => {
    const countMessage = () => {
      if (++received === PEER_COUNT * MESSAGE_COUNT) resolve();
    };
    const peers = Array.from({ length: PEER_COUNT }, () => createPeer(() => {}, countMessage));
    remote.once("message", (answers) => {
      for (const [index, peer] of peers.entries()) peer.setRemoteDescription(answers[index]);
    });
    Promise.all(peers.map(describe)).then((offers) => remote.send(offers));
  });
  process.send({ received });
  remote.kill();
  process.disconnect();
}

if (process.argv[2] === "remote") runRemote();
else run();
