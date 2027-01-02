"use strict";

// Offers one channel from a fixed port and reports the messages that come back.
const { RTCPeerConnection, nonstandard } = require("../..");

const port = Number(process.argv[2]);
const peerConnection = new RTCPeerConnection();
nonstandard.configurePeerConnection(peerConnection, {
  bindAddress: "127.0.0.1",
  portRange: { min: port, max: port },
});
const channel = peerConnection.createDataChannel("echo");
channel.onopen = () => channel.send("hello");
channel.onmessage = ({ data }) => process.send({ echo: data });
peerConnection.onicegatheringstatechange = () => {
  if (peerConnection.iceGatheringState === "complete") {
    process.send({ sdp: peerConnection.localDescription.sdp });
  }
};
process.on("message", ({ sdp }) => peerConnection.setRemoteDescription({ type: "answer", sdp }));
peerConnection.setLocalDescription();
