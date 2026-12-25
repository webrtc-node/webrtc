"use strict";

// Closes peers with sends still queued while the remote side keeps sending small
// messages, then checks that the process can still connect new peers.
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("../..");

const PEER_COUNT = 2;
const ROUNDS = 4;
const QUEUED_SENDS = 100000;
const payload = Buffer.alloc(20);

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

function flood(channel) {
  if (channel.readyState !== "open") return;
  while (channel.bufferedAmount < 400000) channel.send(payload);
  setImmediate(flood, channel);
}

async function runRemote() {
  let peers = [];
  process.on("message", async (offers) => {
    for (const peer of peers) peer.close();
    peers = offers.map(() => new RTCPeerConnection());
    const answers = peers.map(async (peer, index) => {
      peer.ondatachannel = ({ channel }) => {
        channel.onopen = () => flood(channel);
      };
      await peer.setRemoteDescription(offers[index]);
      return describe(peer);
    });
    process.send(await Promise.all(answers));
  });
}

async function runRound(remote) {
  const peers = Array.from({ length: PEER_COUNT }, () => new RTCPeerConnection());
  const channels = peers.map((peer) => peer.createDataChannel("load"));
  const receiving = channels.map((channel) => once(channel, "message"));
  remote.send(await Promise.all(peers.map(describe)));
  const [answers] = await once(remote, "message");
  await Promise.all(peers.map((peer, index) => peer.setRemoteDescription(answers[index])));
  await Promise.all(receiving);
  await delay(200);

  for (const channel of channels) {
    for (let index = 0; index < QUEUED_SENDS; index++) channel.send(payload);
  }
  for (const peer of peers) peer.close();
  await delay(200);
}

async function run() {
  const remote = fork(__filename, ["remote"], { windowsHide: true });
  for (let round = 1; round <= ROUNDS; round++) {
    await runRound(remote);
    process.send({ round });
  }
  remote.kill();
  process.disconnect();
}

if (process.argv[2] === "remote") runRemote();
else run();
