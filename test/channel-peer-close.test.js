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
    // One side can open 512 channels.
    for (let round = 0; round < 4000 && local.connectionState === "connected"; round++) {
      if (round < 500) local.createDataChannel("late");
      if (channel.readyState === "open") channel.send("late");
      if (round % 4 === 0) await nextImmediate();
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

test("a channel that opens while the remote peer closes reports an error", async () => {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  local.onicecandidate = ({ candidate }) => remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => local.addIceCandidate(candidate);
  try {
    const first = local.createDataChannel("first");
    const received = once(remote, "datachannel");
    await local.setLocalDescription();
    await remote.setRemoteDescription(local.localDescription);
    await remote.setLocalDescription();
    await local.setRemoteDescription(remote.localDescription);
    const [{ channel }] = await received;
    if (channel.readyState !== "open") await once(channel, "open");
    if (first.readyState !== "open") await once(first, "open");

    // The remote peer keeps a connection with a new channel for a moment, so this one arrives.
    local.onicecandidate = null;
    remote.close();
    const late = local.createDataChannel("late");
    const errors = [];
    late.onerror = ({ error }) => errors.push(error.errorDetail);
    await once(late, "close");
    assert.deepEqual(errors, ["sctp-failure"]);
  } finally {
    local.close();
    remote.close();
  }
});

test("a channel that ends before the connection reports it still gets an error", async () => {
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

    // Another native thread reports the state, so it can be later than the channel.
    const handle = local._handleNativeEvent;
    local._handleNativeEvent = function (event) {
      if (event.type.endsWith("connectionstatechange"))
        setTimeout(() => handle.call(this, event), 50);
      else handle.call(this, event);
    };
    const errors = [];
    channel.onerror = ({ error }) => errors.push(error.errorDetail);
    local.onicecandidate = null;
    remote.close();
    await once(channel, "close");
    assert.deepEqual(errors, ["sctp-failure"]);
  } finally {
    local.close();
    remote.close();
  }
});
