"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

async function exchange(offerer, answerer, beforeAnswer = async () => {}) {
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription.toJSON());
  await beforeAnswer();
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription.toJSON());
}

async function gathered(peer) {
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
}

function setup(t) {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  const channel = offerer.createDataChannel("data");
  const opened = once(channel, "open", { signal: AbortSignal.timeout(5000) });
  return { offerer, answerer, channel, opened };
}

for (const sameOfferer of [true, false]) {
  const who = sameOfferer ? "the first offerer" : "the first answerer";
  test(`peers connect with candidates that only a new offer from ${who} carries`, async (t) => {
    const { offerer, answerer, channel, opened } = setup(t);
    await exchange(offerer, answerer);
    await Promise.all([gathered(offerer), gathered(answerer)]);
    assert.equal(channel.readyState, "connecting");
    if (sameOfferer) await exchange(offerer, answerer);
    else await exchange(answerer, offerer);
    await opened;
  });
}

test("candidates trickled while a new offer waits for its answer are used", async (t) => {
  const { offerer, answerer, opened } = setup(t);
  const candidates = [];
  offerer.onicecandidate = ({ candidate }) => candidate?.candidate && candidates.push(candidate);
  await exchange(offerer, answerer);
  await gathered(offerer);
  // Only the answerer learns candidates, and only during the second exchange.
  const offer = offerer.localDescription.toJSON();
  offer.sdp = offer.sdp.replace(/^a=(candidate:|end-of-candidates).*\r\n/gm, "");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offer);
  for (const candidate of candidates) await answerer.addIceCandidate(candidate);
  await answerer.setLocalDescription();
  await opened;
});

test("a repeated remote offer adds its candidates before the answer", async (t) => {
  const { offerer, answerer, opened } = setup(t);
  await exchange(offerer, answerer);
  await gathered(offerer);
  const complete = offerer.localDescription.toJSON();
  const bare = { type: "offer", sdp: complete.sdp.replace(/^a=(candidate:|end-of-).*\r\n/gm, "") };
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(bare);
  await answerer.setRemoteDescription(complete);
  await answerer.setLocalDescription();
  await opened;
});
