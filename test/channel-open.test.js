"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { setImmediate: nextImmediate, setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

// Creates channels until the connection is up, so that some of them are created
// at the moment SCTP connects.
async function createChannelsWhileConnecting() {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  const received = [];
  answerer.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => received.push(data);
  };
  let created = 0;
  let ended = 0;
  const create = () => {
    const label = String(created++);
    const channel = offerer.createDataChannel(label);
    channel.onopen = () => channel.send(label);
    channel.onclose = () => ended++;
  };
  try {
    create();
    await offerer.setLocalDescription();
    await answerer.setRemoteDescription(offerer.localDescription);
    await answerer.setLocalDescription();
    await offerer.setRemoteDescription(answerer.localDescription);
    while (offerer.connectionState !== "connected" && created < 4000) {
      for (let index = 0; index < 3; index++) create();
      await nextImmediate();
    }
    const deadline = Date.now() + 5000;
    while (received.length < created && !ended && Date.now() < deadline) await delay(5);
    await delay(30);
    return {
      missing: created - new Set(received).size,
      repeated: received.length - new Set(received).size,
      ended,
    };
  } finally {
    offerer.close();
    answerer.close();
  }
}

test("channels created while the connection opens stay open and deliver", async () => {
  for (let round = 0; round < 10; round++) {
    const results = await Promise.all(Array.from({ length: 8 }, createChannelsWhileConnecting));
    for (const result of results) {
      assert.deepEqual(result, { missing: 0, repeated: 0, ended: 0 });
    }
  }
});

// Closes channels one by one while the native threads connect the peers.
async function closeChannelsWhileConnecting() {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  const [offerer, answerer] = peers;
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  const announced = [];
  answerer.ondatachannel = ({ channel }) => announced.push(channel);
  try {
    const closing = Array.from({ length: 24 }, () => offerer.createDataChannel("closing"));
    const kept = offerer.createDataChannel("kept");
    await offerer.setLocalDescription();
    await answerer.setRemoteDescription(offerer.localDescription);
    await answerer.setLocalDescription();
    await offerer.setRemoteDescription(answerer.localDescription);
    while (closing.length) {
      const until = performance.now() + Math.random() * 0.4;
      while (performance.now() < until);
      if (offerer.connectionState !== "new") closing.pop().close();
      await nextImmediate();
    }
    const deadline = Date.now() + 5000;
    while (kept.readyState !== "open" && Date.now() < deadline) await delay(5);
    await delay(100);
    const left = () =>
      announced.filter(({ label, readyState }) => label === "closing" && readyState !== "closed");
    while (left().length && Date.now() < deadline) await delay(20);
    return { kept: kept.readyState, left: left().length };
  } finally {
    for (const peer of peers) peer.close();
  }
}

test("channels closed while SCTP connects do not stay open on the other side", async () => {
  // The threads rarely meet, so this takes many connections at different stages.
  let started = 0;
  const run = async () => {
    while (started++ < 160) {
      assert.deepEqual(await closeChannelsWhileConnecting(), { kept: "open", left: 0 });
    }
  };
  await Promise.all(Array.from({ length: 8 }, run));
});

test("channels without a stream report an error and close, and the others open", async () => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  try {
    // Each peer can open half of the 1024 streams.
    const channels = Array.from({ length: 520 }, () => offerer.createDataChannel("channel"));
    const events = [];
    for (const channel of channels) {
      channel.onerror = ({ error }) => events.push(error.errorDetail);
      channel.onclose = () => events.push("close");
    }
    await offerer.setLocalDescription();
    await answerer.setRemoteDescription(offerer.localDescription);
    await answerer.setLocalDescription();
    await offerer.setRemoteDescription(answerer.localDescription);
    const count = (state) => channels.filter(({ readyState }) => readyState === state).length;
    const deadline = Date.now() + 10_000;
    while (count("connecting") && Date.now() < deadline) await delay(20);
    assert.deepEqual([count("open"), count("closed")], [512, 8]);
    assert.deepEqual(events, Array(8).fill(["data-channel-failure", "close"]).flat());
    assert.throws(() => offerer.createDataChannel("late"), { name: "OperationError" });

    // A closed channel gives its stream back.
    channels[0].close();
    while (channels[0].readyState !== "closed" && Date.now() < deadline) await delay(20);
    let replacement;
    while (!replacement && Date.now() < deadline) {
      await delay(20);
      try {
        replacement = offerer.createDataChannel("replacement");
      } catch {}
    }
    while (replacement.readyState !== "open" && Date.now() < deadline) await delay(20);
    assert.equal(replacement.readyState, "open");
  } finally {
    offerer.close();
    answerer.close();
  }
});

test("a channel can recover its open event after an earlier attempt expired", async (t) => {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const [offerer, answerer] = peers;
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  const first = offerer.createDataChannel("first");
  const opened = new Promise((resolve) => {
    first.onopen = resolve;
  });
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await opened;
  while (offerer._dataChannelOpenRepairScheduled) await delay(5);

  // An attempt that ran out of time while some channel stayed connecting.
  offerer._dataChannelOpenRepairDeadline = Date.now() - 1;
  offerer._scheduleDataChannelOpenRepair();
  assert.equal(offerer._dataChannelOpenRepairScheduled, false);
  offerer.createDataChannel("second");
  assert.equal(offerer._dataChannelOpenRepairScheduled, true);
});
