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
  const threadCount = () =>
    Number(/Threads:\s+(\d+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]);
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
