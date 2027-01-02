"use strict";
const assert = require("node:assert/strict");
const { once } = require("node:events");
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
