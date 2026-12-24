"use strict";

// Offers a channel and sends numbered messages as fast as bufferedAmount allows.
const { parentPort, workerData } = require("node:worker_threads");
const { RTCPeerConnection } = require("../..");

const HIGH_WATER = 1024 * 1024;
const { size, count } = workerData;
const peer = new RTCPeerConnection();
const channel = peer.createDataChannel("fast");
const control = peer.createDataChannel("control");
const payload = Buffer.alloc(size);
let sent = 0;

function send() {
  while (channel.readyState === "open" && sent < count && channel.bufferedAmount < HIGH_WATER) {
    payload.writeUInt32LE(sent++);
    channel.send(payload);
  }
  parentPort.postMessage({ sent });
}

channel.bufferedAmountLowThreshold = HIGH_WATER / 4;
channel.onbufferedamountlow = send;
channel.onopen = send;
channel.onclose = () => control.send("still open");
peer.onicegatheringstatechange = () => {
  if (peer.iceGatheringState === "complete") parentPort.postMessage(peer.localDescription.toJSON());
};
parentPort.on("message", (answer) => peer.setRemoteDescription(answer));
peer.setLocalDescription();
