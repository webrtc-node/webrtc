"use strict";

// Streams 64 MiB through a data channel without unbounded buffering. The sender
// pauses when bufferedAmount passes a high-water mark and resumes on
// bufferedamountlow, the same pattern browsers use.
//
//   node examples/backpressure.js

const { RTCPeerConnection } = require("..");

const TOTAL_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

const TIMEOUT_MS = 60_000;

// Rejects when the transfer fails, so that the script never ends early with success.
function transfer(sender, receiver) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out")), TIMEOUT_MS);
    const finish = (callback, value) => {
      clearTimeout(timer);
      callback(value);
    };
    const fail = (error) => finish(reject, error);

    sender.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) receiver.addIceCandidate(candidate).catch(fail);
    });
    receiver.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) sender.addIceCandidate(candidate).catch(fail);
    });

    let received = 0;
    receiver.addEventListener("datachannel", ({ channel }) => {
      channel.binaryType = "arraybuffer";
      channel.addEventListener("message", ({ data }) => {
        received += data.byteLength;
        if (received === TOTAL_BYTES) finish(resolve);
      });
    });

    const channel = sender.createDataChannel("file");
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.addEventListener("close", () => fail(new Error("The channel closed early")));
    channel.addEventListener("open", async () => {
      try {
        const chunk = new Uint8Array(CHUNK_BYTES);
        for (let sent = 0; sent < TOTAL_BYTES; sent += CHUNK_BYTES) {
          if (channel.bufferedAmount > HIGH_WATER) {
            await new Promise((resume) =>
              channel.addEventListener("bufferedamountlow", resume, { once: true }),
            );
          }
          channel.send(chunk);
        }
      } catch (error) {
        fail(error);
      }
    });

    connect(sender, receiver).catch(fail);
  });
}

async function connect(sender, receiver) {
  await sender.setLocalDescription();
  await receiver.setRemoteDescription(sender.localDescription);
  await receiver.setLocalDescription();
  await sender.setRemoteDescription(receiver.localDescription);
}

async function main() {
  const sender = new RTCPeerConnection();
  const receiver = new RTCPeerConnection();
  const started = performance.now();
  try {
    await transfer(sender, receiver);
    const seconds = (performance.now() - started) / 1000;
    console.log(`received ${TOTAL_BYTES / 1048576} MiB in ${seconds.toFixed(2)} s`);
  } finally {
    sender.close();
    receiver.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
