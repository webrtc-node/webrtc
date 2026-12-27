"use strict";

// Opens and closes channels with long names, up to 50 at a time.
const { parentPort, workerData } = require("node:worker_threads");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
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

// A closed channel keeps its stream until the other side has reset it too, which takes
// longer when packets are lost. Until then there may be no stream for a new channel.
async function createChannel() {
  for (;;) {
    try {
      return peer.createDataChannel(name, { protocol: name });
    } catch (error) {
      if (error.message !== "Too many DataChannels") throw error;
      await delay(20);
    }
  }
}

async function run() {
  for (let i = 0; i < count; i += 50) {
    const channels = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const channel = await createChannel();
        await once(channel, "open");
        return channel;
      }),
    );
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
