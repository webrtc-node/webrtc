"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

const LARGE_MESSAGES = 128;

// Large messages used to keep the connection until their channel had nothing left to
// send, so a small message on another channel could wait for hundreds of milliseconds.
test("a small message does not wait for everything queued on another channel", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);

  let largeReceived = 0;
  const largeBeforeSmall = new Promise((resolve) => {
    answerer.ondatachannel = ({ channel }) => {
      channel.onmessage = () => {
        if (channel.label === "large") largeReceived++;
        else resolve(largeReceived);
      };
    };
  });
  const large = offerer.createDataChannel("large");
  const small = offerer.createDataChannel("small");
  const opened = Promise.all([once(large, "open"), once(small, "open")]);
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await opened;

  const payload = new Uint8Array(256 * 1024);
  for (let i = 0; i < LARGE_MESSAGES; i++) large.send(payload);
  small.send("small");

  const before = await largeBeforeSmall;
  assert.ok(
    before < LARGE_MESSAGES / 2,
    `${before} of ${LARGE_MESSAGES} large messages came first`,
  );
});
