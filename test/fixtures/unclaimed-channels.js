"use strict";

// Opens channels with long names, 10 at a time, sends one byte on each and closes
// it. Reports how many have closed. Echoes messages on the channel with id 0.
const { once } = require("node:events");
const { RTCPeerConnection } = require("../..");

const name = "n".repeat(60000);
const peer = new RTCPeerConnection();
const control = peer.createDataChannel("own", { negotiated: true, id: 0 });
control.onmessage = ({ data }) => control.send(data);

let closed = 0;

async function run() {
  for (;;) {
    const channel = peer.createDataChannel(name);
    await once(channel, "open");
    channel.send("x");
    channel.close();
    await once(channel, "close");
    process.send({ closed: ++closed });
  }
}

control.onopen = () => {
  for (let i = 0; i < 10; i++) run();
};
peer.onicegatheringstatechange = () => {
  if (peer.iceGatheringState === "complete") {
    process.send({ offer: peer.localDescription.toJSON() });
  }
};
process.on("message", (answer) => peer.setRemoteDescription(answer));
peer.setLocalDescription();
