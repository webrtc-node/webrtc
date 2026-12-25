"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { setImmediate: nextImmediate } = require("node:timers/promises");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

// Creates channels until the peer reports that the remote side closed.
async function createChannelsDuringClose() {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  local.onicecandidate = ({ candidate }) => remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => local.addIceCandidate(candidate);
  try {
    const channel = local.createDataChannel("first");
    const opened = once(channel, "open");
    await local.setLocalDescription();
    await remote.setRemoteDescription(local.localDescription);
    await remote.setLocalDescription();
    await local.setRemoteDescription(remote.localDescription);
    await opened;
    const errors = [];
    channel.onerror = ({ error }) => errors.push(error.errorDetail);
    local.onicecandidate = null; // A closed peer rejects candidates.
    remote.close();
    for (let created = 0; created < 4000 && local.connectionState === "connected"; created++) {
      local.createDataChannel("late");
      if (channel.readyState === "open") channel.send("late");
      if (created % 4 === 0) await nextImmediate();
    }
    while (channel.readyState !== "closed") await once(channel, "close");
    assert.deepEqual(errors, ["sctp-failure"]);
  } finally {
    local.close();
    remote.close();
  }
}

test("creating and using channels while the remote peer closes reports only the close", async () => {
  for (let round = 0; round < 10; round++) {
    await Promise.all(Array.from({ length: 8 }, createChannelsDuringClose));
  }
});
