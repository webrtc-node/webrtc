"use strict";

// Exits while V8 still frees the received messages on another thread.
const { RTCPeerConnection } = require("../..");

const MESSAGE_COUNT = 400;
const message = new Uint8Array(64 * 1024);

async function run() {
  const sender = new RTCPeerConnection();
  const receiver = new RTCPeerConnection();
  sender.onicecandidate = ({ candidate }) => candidate && receiver.addIceCandidate(candidate);
  receiver.onicecandidate = ({ candidate }) => candidate && sender.addIceCandidate(candidate);

  let received = 0;
  receiver.ondatachannel = ({ channel }) => {
    channel.binaryType = "arraybuffer";
    channel.onmessage = () => {
      if (++received < MESSAGE_COUNT) return;
      sender.close();
      receiver.close();
    };
  };
  const channel = sender.createDataChannel("messages");
  channel.onopen = () => {
    for (let index = 0; index < MESSAGE_COUNT; index++) channel.send(message);
  };

  await sender.setLocalDescription();
  await receiver.setRemoteDescription(sender.localDescription);
  await receiver.setLocalDescription();
  await sender.setRemoteDescription(receiver.localDescription);
}

process.on("exit", () => global.gc());
run();
