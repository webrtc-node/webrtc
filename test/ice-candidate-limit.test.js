"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { connectedPeers, exchange, gathered, negotiated, opened } = require("./fixtures/peers");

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

const loopback = (port) => `candidate:${port} 1 udp 1 127.0.0.1 ${port} typ host`;

// Records what reaches the native peer from now on.
function recordNativeCandidates(peer) {
  const forwarded = [];
  const native = peer._native;
  const { addRemoteCandidate } = native;
  Object.defineProperty(native, "addRemoteCandidate", {
    value(candidate) {
      forwarded.push(candidate.candidate);
      return addRemoteCandidate.call(native, candidate);
    },
  });
  return forwarded;
}

test("rolling back an offer keeps the candidates of the connected generation", async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const channels = negotiated(peers);
  await exchange(remote, local);
  await opened(channels);
  await Promise.all(peers.map(gathered));
  // The end of candidates follows the last one through the signaling of this test.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const forwarded = recordNativeCandidates(local);
  const ice = local.sctp.transport.iceTransport;
  const limit = 400;
  for (let round = 0; round < 2; round++) {
    for (let index = 0; index < limit; index++)
      await local.addIceCandidate({
        candidate: loopback(10_000 + round * limit + index),
        sdpMid: "0",
      });
    await remote.setLocalDescription();
    await local.setRemoteDescription(remote.localDescription);
    await local.setRemoteDescription({ type: "rollback" });
    await remote.setLocalDescription({ type: "rollback" });
    assert.ok(forwarded.length < limit, `${forwarded.length} candidates reached native`);
    assert.equal(ice.getRemoteCandidates().length, limit);
  }

  // A rolled-back restart leaves none of its candidates behind.
  const before = ice.getRemoteCandidates().map(({ candidate }) => candidate);
  remote.restartIce();
  await remote.setLocalDescription();
  await local.setRemoteDescription(remote.localDescription);
  await local.addIceCandidate({ candidate: loopback(9), sdpMid: "0" });
  assert.ok(ice.getRemoteCandidates().length < limit);
  await local.setRemoteDescription({ type: "rollback" });
  assert.deepEqual(
    ice.getRemoteCandidates().map(({ candidate }) => candidate),
    before,
  );
  await local.addIceCandidate({ candidate: loopback(8), sdpMid: "0" });
  assert.ok(forwarded.length < limit, `${forwarded.length} candidates reached native`);
});

test("copies of a candidate before the answer take one place", async (t) => {
  const [caller, callee] = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    caller.close();
    callee.close();
  });
  caller.createDataChannel("copies");
  await caller.setLocalDescription();
  const { type, sdp } = await caller.createOffer();
  const [, usernameFragment] = /^a=ice-ufrag:(\S+)/m.exec(sdp);
  const inline = loopback(5000);
  const lines = sdp.replace(/^a=(candidate:.*|end-of-candidates)\r\n/gm, "");
  await callee.setRemoteDescription({ type, sdp: `${lines}a=${inline}\r\n` });
  const forwarded = recordNativeCandidates(callee);

  const copies = [
    { sdpMid: "0" },
    { sdpMLineIndex: 0 },
    { sdpMid: "0", sdpMLineIndex: 0 },
    { sdpMid: "0", usernameFragment },
  ];
  for (const candidate of [inline, loopback(5001), `${loopback(5001)}\r\n`]) {
    for (const copy of copies) await callee.addIceCandidate({ candidate, ...copy });
  }
  // With a valid mid, the index does not matter.
  for (let sdpMLineIndex = 0; sdpMLineIndex < 400; sdpMLineIndex++) {
    await callee.addIceCandidate({ candidate: loopback(5001), sdpMid: "0", sdpMLineIndex });
  }
  await callee.addIceCandidate({ candidate: loopback(5002), sdpMid: "0" });
  await callee.setLocalDescription();
  assert.deepEqual(forwarded, [inline, loopback(5001), loopback(5002)]);
  const known = callee.sctp.transport.iceTransport.getRemoteCandidates();
  assert.deepEqual(
    known.map(({ candidate }) => candidate),
    forwarded,
  );
});

test("a duplicate-filled answer leaves room for inline and trickled candidates", async (t) => {
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  caller.createDataChannel("answer");
  await caller.setLocalDescription();
  await callee.setRemoteDescription(caller.localDescription);
  await callee.setLocalDescription();
  const { type, sdp } = callee.localDescription;
  const lines = sdp.replace(/^a=(candidate:.*|end-of-candidates)\r\n/gm, "");
  const duplicates = `a=${loopback(5000)}\r\n`.repeat(400);
  const answer = `${lines}${duplicates}a=${loopback(5001)}\r\n`;
  await caller.setRemoteDescription({ type, sdp: answer });
  assert.equal(caller.remoteDescription.sdp, answer);
  assert.equal(caller._remoteCandidatesForwardedToNative, 2);
  const forwarded = recordNativeCandidates(caller);
  await caller.addIceCandidate({ sdpMid: "0", candidate: loopback(5002) });
  assert.deepEqual(forwarded, [loopback(5002)]);
  assert.ok(caller.remoteDescription.sdp.includes(loopback(5002)));
});
