"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

async function offerWithCandidates(t, line) {
  const offerer = new RTCPeerConnection();
  t.after(() => offerer.close());
  offerer.createDataChannel("limit");
  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  let sdp = offer.sdp;
  for (let i = 0; i < 6000; i += 1) sdp += line(i);
  return sdp;
}

function threadCount() {
  return Number(/Threads:\s+(\d+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]);
}

test("a remote offer with many address candidates stays within the limit", async (t) => {
  const sdp = await offerWithCandidates(
    t,
    (i) => `a=candidate:${i} 1 UDP ${2000 + i} 10.${(i >> 8) & 255}.${i & 255}.1 9 typ host\r\n`,
  );
  const answerer = new RTCPeerConnection();
  t.after(() => answerer.close());

  const started = Date.now();
  await answerer.setRemoteDescription({ type: "offer", sdp });
  await answerer.setLocalDescription();
  const elapsed = Date.now() - started;

  assert.ok(
    answerer._remoteIceCandidates.length <= 400,
    `remembered remote candidates not bounded: ${answerer._remoteIceCandidates.length}`,
  );
  assert.ok(elapsed < 2000, `processing the candidates took ${elapsed}ms`);
});

test("a remote offer with many hostname candidates stays within the limit", async (t) => {
  if (process.platform !== "linux") {
    t.skip("thread count is read from /proc on Linux only");
    return;
  }
  const sdp = await offerWithCandidates(
    t,
    (i) => `a=candidate:${i} 1 UDP ${2000 + i} host-${i}.invalid 9 typ host\r\n`,
  );
  const answerer = new RTCPeerConnection();
  t.after(() => answerer.close());

  const before = threadCount();
  await answerer.setRemoteDescription({ type: "offer", sdp });
  await answerer.setLocalDescription();
  const grew = threadCount() - before;

  assert.ok(grew < 1000, `thread count grew by ${grew}`);
});

test("a remote answer with many hostname candidates stays within the limit", async (t) => {
  if (process.platform !== "linux") {
    t.skip("thread count is read from /proc on Linux only");
    return;
  }
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  const channel = offerer.createDataChannel("limit");
  const opened = new Promise((resolve) => {
    channel.onopen = resolve;
  });
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  // The usable candidates come first, so the peers still connect.
  await new Promise((resolve) => {
    if (answerer.iceGatheringState === "complete") resolve();
    answerer.onicegatheringstatechange = () => {
      if (answerer.iceGatheringState === "complete") resolve();
    };
  });
  let sdp = answerer.localDescription.sdp;
  for (let i = 0; i < 6000; i += 1) {
    sdp += `a=candidate:${i} 1 UDP ${2000 + i} host-${i}.invalid 9 typ host\r\n`;
  }

  const before = threadCount();
  await offerer.setRemoteDescription({ type: "answer", sdp });
  const grew = threadCount() - before;

  assert.ok(grew < 1000, `thread count grew by ${grew}`);
  await opened;
});

test("trickled candidates past the limit are accepted but not stored", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  offerer.createDataChannel("limit");
  await answerer.setRemoteDescription(await offerer.createOffer());
  await answerer.setLocalDescription();

  const candidate = (i) => ({
    candidate: `candidate:${i} 1 UDP ${2000 + i} 10.${(i >> 8) & 255}.${i & 255}.1 9 typ host`,
    sdpMid: "0",
  });
  await Promise.all(Array.from({ length: 1000 }, (_, i) => answerer.addIceCandidate(candidate(i))));
  await answerer.addIceCandidate({ candidate: "", sdpMid: "0" });

  const { sdp } = answerer.remoteDescription;
  assert.equal(sdp.match(/^a=candidate:/gm).length, 400);
  assert.match(sdp, /^a=end-of-candidates\r$/m);
  await assert.rejects(answerer.addIceCandidate({ candidate: "candidate:bad", sdpMid: "0" }), {
    name: "OperationError",
  });
});

test("repeated candidates do not use up the limit", async (t) => {
  const [offerer, answerer] = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  offerer.createDataChannel("limit");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  const candidate = (host) => ({
    candidate: `candidate:1 1 UDP 2000 192.0.2.${host} 9 typ host`,
    sdpMid: "0",
  });
  const before = answerer._remoteCandidatesForwardedToNative;
  for (let i = 0; i < 400; i += 1) await answerer.addIceCandidate(candidate(1));
  await answerer.addIceCandidate(candidate(2));
  assert.equal(answerer._remoteCandidatesForwardedToNative, before + 2);
});
