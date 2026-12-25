"use strict";

const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { RTCPeerConnection } = require("../..");

// Time for sent packets to reach the blocked peer's native callbacks.
const SETTLE_MS = 200;

async function gather(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

async function connectWorker(peer) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(__filename, { workerData: signal });
  const failed = once(worker, "error").then(([error]) => Promise.reject(error));
  failed.catch(() => {});
  let steps = 0;
  try {
    worker.postMessage(await gather(peer));
    const [answer] = await Promise.race([once(worker, "message"), failed]);
    await peer.setRemoteDescription(answer);
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  const start = (step) => {
    steps += 1;
    worker.postMessage(step);
  };
  return {
    worker,
    start,
    // Finishes every started step while this thread cannot dispatch native events.
    blockDuring(step, action = () => {}) {
      start(step);
      action();
      for (let done = Atomics.load(signal, 0); done < steps; done = Atomics.load(signal, 0)) {
        if (Atomics.wait(signal, 0, done, 10000) === "timed-out") {
          throw new Error(`Worker did not finish ${step}`);
        }
      }
    },
  };
}

function runWorker() {
  const signal = workerData;
  const peer = new RTCPeerConnection();
  const channels = new Map();
  let greetings = 0;
  let announced = () => {};
  peer.ondatachannel = ({ channel }) => {
    channels.set(channel.label, channel);
    announced();
  };
  const getChannel = async (label) => {
    while (!channels.has(label)) await new Promise((resolve) => (announced = resolve));
    return channels.get(label);
  };
  const drained = async (channel) => {
    while (channel.bufferedAmount) await delay(1);
    await delay(SETTLE_MS);
  };
  const steps = {
    async send() {
      const channel = await getChannel("busy");
      channel.send("first");
      channel.send("second");
      await drained(channel);
    },
    async greet() {
      const channel = await getChannel("new");
      for (let i = 0; i < 2; i++) channel.send(`greeting ${++greetings}`);
      await drained(channel);
    },
    async openSendAndClose() {
      const channel = peer.createDataChannel("last");
      if (channel.readyState !== "open") await once(channel, "open");
      channel.send("only");
      await drained(channel);
      peer.close();
      await delay(SETTLE_MS);
    },
    async sendAndClose() {
      const channel = await getChannel("busy");
      channel.send("last");
      await drained(channel);
      peer.close();
      await delay(SETTLE_MS);
    },
  };
  let tail = Promise.resolve();
  // This listener also keeps the worker alive while it waits for native events.
  parentPort.on("message", (message) => {
    tail = tail.then(async () => {
      if (typeof message !== "string") {
        await peer.setRemoteDescription(message);
        parentPort.postMessage(await gather(peer));
        return;
      }
      await steps[message]();
      Atomics.add(signal, 0, 1);
      Atomics.notify(signal, 0);
    });
  });
}

if (!isMainThread) runWorker();

module.exports = { connectWorker };
