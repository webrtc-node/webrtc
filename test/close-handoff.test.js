"use strict";
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

async function connect(t, channelCount) {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    local.close();
    remote.close();
  });
  local.onicecandidate = ({ candidate }) => candidate && remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => candidate && local.addIceCandidate(candidate);
  const channels = Array.from({ length: channelCount }, (_, id) => [
    local.createDataChannel("", { negotiated: true, id }),
    remote.createDataChannel("", { negotiated: true, id }),
  ]);
  const opened = channels.flat().map((channel) => once(channel, "open"));
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription();
  await local.setRemoteDescription(remote.localDescription);
  await Promise.all(opened);
  return { local, channels };
}

test("close() hands off its messages while other peers keep the send queue busy", async (t) => {
  const busy = await connect(t, 200);
  const closing = await connect(t, 1);
  const [[sender, receiver]] = closing.channels;
  let received = 0;
  receiver.onmessage = () => received++;
  const closed = once(receiver, "close");

  const payload = Buffer.alloc(1000);
  for (let i = 0; i < 250; i++) for (const [channel] of busy.channels) channel.send(payload);
  for (let i = 0; i < 100; i++) sender.send("last");
  closing.local.close();

  await closed;
  assert.equal(received, 100);
});

test("messages sent before close() arrive when the process ends right after", {
  timeout: 30_000,
}, async (t) => {
  const count = 20_000;
  const args = [String(count), "1000"];
  const child = fork(path.join(__dirname, "fixtures/close-and-exit.js"), args);
  const peer = new RTCPeerConnection();
  t.after(() => {
    child.kill();
    peer.close();
  });
  const channel = peer.createDataChannel("");
  let received = 0;
  channel.onmessage = () => received++;
  channel.onopen = () => channel.send("start");
  const closed = once(channel, "close");

  const answered = new Promise((resolve, reject) => {
    child.on("message", ({ description, candidate }) => {
      if (description) peer.setRemoteDescription(description).then(resolve, reject);
      else answered.then(() => peer.addIceCandidate(candidate)).catch(reject);
    });
  });
  peer.onicecandidate = ({ candidate }) => candidate && child.send({ candidate });
  await peer.setLocalDescription();
  child.send({ description: peer.localDescription });
  await answered;

  await closed;
  assert.equal(received, count);
});
