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
