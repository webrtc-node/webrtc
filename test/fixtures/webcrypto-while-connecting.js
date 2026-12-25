"use strict";

const { RTCPeerConnection, nonstandard } = require("../..");

const { subtle } = globalThis.crypto;
const data = new Uint8Array(1 << 20);
const algorithm = { name: "AES-GCM", iv: new Uint8Array(12) };

// Keeps a WebCrypto job on the thread pool while `step` runs on this thread.
async function during(key, step) {
  const job = subtle.encrypt(algorithm, key, data);
  const result = await step();
  await job;
  return result;
}

(async () => {
  const key = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  const channel = await during(key, () => offerer.createDataChannel("webcrypto"));
  const opened = new Promise((resolve) => {
    channel.onopen = resolve;
  });
  await during(key, () => offerer.setLocalDescription());
  await during(key, () => answerer.setRemoteDescription(offerer.localDescription));
  await during(key, () => answerer.setLocalDescription());
  offerer.onicecandidate = ({ candidate }) => candidate && answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => candidate && offerer.addIceCandidate(candidate);
  await during(key, () => offerer.setRemoteDescription(answerer.localDescription));
  while (channel.readyState !== "open") await during(key, () => Promise.race([opened, null]));
  await during(key, () => {
    try {
      nonstandard.importCertificate({ certificatePem: "invalid", privateKeyPem: "invalid" });
    } catch {
      // Only the errors that this call leaves behind matter here.
    }
  });
  await during(key, () => {
    offerer.close();
    answerer.close();
  });
  process.exit(0);
})();
