"use strict";

const { RTCPeerConnection } = require("..");

async function connect(pc1, pc2) {
  const offer = await pc1.createOffer();
  await pc1.setLocalDescription(offer);
  await pc2.setRemoteDescription(pc1.localDescription);

  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(pc2.localDescription);
}

async function main() {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  const message = "hello from Node";
  let timeout;

  pc1.addEventListener("icecandidate", ({ candidate }) => {
    if (candidate) pc2.addIceCandidate(candidate).catch(console.error);
  });
  pc2.addEventListener("icecandidate", ({ candidate }) => {
    if (candidate) pc1.addIceCandidate(candidate).catch(console.error);
  });

  pc2.addEventListener("datachannel", ({ channel }) => {
    channel.addEventListener("message", ({ data }) => {
      console.log(`pc2 received: ${data}`);
      channel.send(`echo: ${data}`);
    });
  });

  try {
    await new Promise((resolve, reject) => {
      // Without this, a connection that never opens would end the script with success.
      timeout = setTimeout(
        () => reject(new Error("Timed out waiting for data-channel echo")),
        10000,
      );
      const channel = pc1.createDataChannel("chat");
      channel.addEventListener("open", () => channel.send(message));
      channel.addEventListener("message", ({ data }) => {
        if (data !== `echo: ${message}`) {
          reject(new Error("Unexpected data-channel echo"));
          return;
        }
        console.log(`pc1 received: ${data}`);
        resolve();
      });
      connect(pc1, pc2).catch(reject);
    });
  } finally {
    clearTimeout(timeout);
    pc1.close();
    pc2.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
