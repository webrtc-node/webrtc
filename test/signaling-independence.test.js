"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { waitFor } = require("./fixtures/remote-datachannel");
const { RTCPeerConnection } = require("..");

test("applying a generated answer leaves the answerer untouched", async (t) => {
  const a = new RTCPeerConnection(),
    b = new RTCPeerConnection();
  t.after(() => {
    a.close();
    b.close();
  });
  a.createDataChannel("independent");
  await a.setLocalDescription();
  await b.setRemoteDescription(a.localDescription);
  const answer = await b.createAnswer();
  await a.setRemoteDescription(answer);
  assert.equal(b.signalingState, "have-remote-offer");
  assert.equal(b.localDescription, null);
  assert.equal(b.iceGatheringState, "new");
  await b.setLocalDescription(answer);
  assert.equal(b.signalingState, "stable");
});

test("generated and serialized candidates use the same operations chain", {
  timeout: 10000,
}, async (t) => {
  const a = new RTCPeerConnection(),
    b = new RTCPeerConnection();
  t.after(() => {
    a.close();
    b.close();
  });
  a.createDataChannel("candidate");
  const first = waitFor(a, "icecandidate");
  await a.setLocalDescription();
  const { candidate } = await first;
  assert.ok(candidate?.candidate);
  const results = await Promise.allSettled([
    b.addIceCandidate(candidate),
    b.addIceCandidate(candidate.toJSON()),
  ]);
  assert.deepEqual(
    results.map((r) => r.reason?.name),
    ["InvalidStateError", "InvalidStateError"],
  );
  assert.equal(b.remoteDescription, null);
  const apply = b.setRemoteDescription(a.localDescription);
  await Promise.all([apply, b.addIceCandidate(candidate)]);
  assert.equal(b.signalingState, "have-remote-offer");
});
