"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setImmediate: nextImmediate, setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

async function connect(t) {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    local.close();
    remote.close();
  });
  local.onicecandidate = ({ candidate }) => candidate && remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => candidate && local.addIceCandidate(candidate);
  const first = local.createDataChannel("first");
  const opened = Promise.all([once(first, "open"), once(remote, "datachannel")]);
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription();
  await local.setRemoteDescription(remote.localDescription);
  await opened;
  return { local, remote };
}

async function createChannel(local, remote, label) {
  const announced = once(remote, "datachannel");
  const channel = local.createDataChannel(label);
  const [event] = await announced;
  return [channel, event.channel];
}

// Sends messages on a channel that reuses the stream of `old` while `old` closes.
// Returns the messages, or null if the new channel got another stream.
async function replaceChannel(local, remote) {
  const [old, remoteOld] = await createChannel(local, remote, "old");
  if (old.readyState !== "open") await once(old, "open");

  // The remote close frees the stream shortly before `old` reports its close.
  remoteOld.close();
  await once(remoteOld, "close");
  await delay(15);
  const [next, remoteNext] = await createChannel(local, remote, "next");
  const received = [];
  next.onmessage = ({ data }) => received.push(data);
  try {
    if (next.id !== remoteOld.id || old.readyState !== "open") return null;
    old.close();
    for (let sent = 0; sent < 50; sent++) {
      remoteNext.send(String(sent));
      await nextImmediate();
    }
    while (received.length < 50) await once(next, "message");
    return received;
  } finally {
    next.close();
    await once(next, "close");
  }
}

test("closing a channel the remote peer closed keeps the messages of its successor", {
  timeout: 15_000,
}, async (t) => {
  const { local, remote } = await connect(t);
  const expected = Array.from({ length: 50 }, (_, index) => String(index));
  for (let reused = 0; reused < 25; ) {
    const received = await replaceChannel(local, remote);
    if (!received) continue;
    assert.deepEqual(received, expected);
    reused++;
  }
});
