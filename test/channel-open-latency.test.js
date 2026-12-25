"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

// setTimeout(callback, 0) waits at least 1 ms. A new channel used several in a
// row, which added milliseconds to every short-lived channel.
test("a new channel opens and delivers without waiting for timers", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  answerer.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => channel.send(data);
  };
  const first = offerer.createDataChannel("first");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await once(first, "open");
  first.send("ready");
  await once(first, "message");

  const { setTimeout: original } = globalThis;
  let zeroDelayTimers = 0;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (!ms) zeroDelayTimers++;
    return original(callback, ms, ...args);
  };
  try {
    const channel = offerer.createDataChannel("second");
    await once(channel, "open");
    channel.send("hello");
    const [{ data }] = await once(channel, "message");
    assert.equal(data, "hello");
  } finally {
    globalThis.setTimeout = original;
  }
  assert.equal(zeroDelayTimers, 0);
});
