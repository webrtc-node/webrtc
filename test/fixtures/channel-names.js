"use strict";

// Opens and closes channels with long names, up to 50 at a time.
const { parentPort, workerData } = require("node:worker_threads");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../..");

// Runs in a worker, or in a child process that must not share its memory.
const { size, count, opened } = workerData ?? {
  size: 60000,
  count: Number(process.argv[2] ?? 3000),
};
const send = (message) => (parentPort ? parentPort.postMessage(message) : process.send(message));
const name = "n".repeat(size);
const peer = new RTCPeerConnection();
const control = peer.createDataChannel("control");

async function run() {
  for (let i = 0; i < count; i += 50) {
    const channels = Array.from({ length: 50 }, () =>
      peer.createDataChannel(name, { protocol: name }),
    );
    await Promise.all(channels.map((channel) => once(channel, "open")));
    for (const channel of channels) channel.close();
    await Promise.all(channels.map((channel) => once(channel, "close")));
    if (opened) Atomics.add(opened, 0, 50);
  }
  send({ done: true });
}

control.onopen = run;
peer.onicegatheringstatechange = () => {
  if (peer.iceGatheringState === "complete") send(peer.localDescription.toJSON());
};
(parentPort ?? process).on("message", (answer) => peer.setRemoteDescription(answer));
peer.setLocalDescription();
