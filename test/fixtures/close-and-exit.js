"use strict";

const { RTCPeerConnection } = require("../..");

// Answers, sends a burst, closes and lets the process end.
const [count, size] = process.argv.slice(2).map(Number);
const peer = new RTCPeerConnection();

peer.onicecandidate = ({ candidate }) => candidate && process.send({ candidate });
peer.ondatachannel = ({ channel }) => {
  const payload = Buffer.alloc(size);
  channel.onmessage = () => {
    for (let sent = 0; sent < count; sent++) channel.send(payload);
    peer.close();
    process.disconnect();
  };
};

process.on("message", async ({ description, candidate }) => {
  if (candidate) return peer.addIceCandidate(candidate);
  await peer.setRemoteDescription(description);
  await peer.setLocalDescription();
  process.send({ description: peer.localDescription });
});
