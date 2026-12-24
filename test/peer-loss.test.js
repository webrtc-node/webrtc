"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../");
const { udpPath } = require("./fixtures/udp-path");

async function gathered(peer) {
  while (peer.iceGatheringState !== "complete")
    await new Promise((resolve) => {
      peer.addEventListener("icegatheringstatechange", resolve, { once: true });
    });
  return peer.localDescription;
}

function record(peer) {
  const states = [];
  const waiting = new Set();
  const update = () => {
    states.push(`${peer.iceConnectionState}/${peer.connectionState}`);
    for (const check of waiting) check();
  };
  peer.addEventListener("connectionstatechange", update);
  return {
    states,
    reached: (state) =>
      new Promise((resolve) => {
        const check = () => {
          if (peer.connectionState !== state) return;
          waiting.delete(check);
          resolve();
        };
        waiting.add(check);
        check();
      }),
  };
}

async function connect(t) {
  const path = await udpPath(t);
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => {
    a.close();
    b.close();
  });
  const channel = a.createDataChannel("data", { negotiated: true, id: 0 });
  const remote = b.createDataChannel("data", { negotiated: true, id: 0 });
  await a.setLocalDescription();
  await b.setRemoteDescription(path.route(0, await gathered(a)));
  await b.setLocalDescription();
  await a.setRemoteDescription(path.route(1, await gathered(b)));
  await Promise.all([channel, remote].map((c) => c.readyState === "open" || once(c, "open")));
  return { path, a, b, channel, remote };
}

test("a silent peer is reported as disconnected and recovers", { timeout: 60_000 }, async (t) => {
  const { path, a, b, channel, remote } = await connect(t);
  const peers = [record(a), record(b)];

  path.cut = true;
  const start = Date.now();
  await Promise.all(peers.map((peer) => peer.reached("disconnected")));
  // A check is due every 4 to 6 seconds, and three requests must go unanswered.
  assert.ok(Date.now() - start < 12_000, `took ${Date.now() - start} ms`);
  assert.equal(channel.readyState, "open");
  assert.equal(a.sctp.transport.state, "connected");

  path.cut = false;
  await Promise.all(peers.map((peer) => peer.reached("connected")));
  const received = once(remote, "message");
  channel.send("after recovery");
  assert.equal((await received)[0].data, "after recovery");
  for (const { states } of peers) {
    assert.equal(states[0], "disconnected/disconnected");
    assert.match(states[1], /^(connected|completed)\/connected$/);
    assert.equal(states.length, 2);
  }
});

// The controlling peer has not nominated its pair yet when the path is cut.
test("a peer lost right after connecting fails when consent expires", async (t) => {
  const { path, a, b } = await connect(t);
  const peers = [record(a), record(b)];
  path.cut = true;
  const start = Date.now();
  await Promise.all(peers.map((peer) => peer.reached("failed")));
  assert.ok(Date.now() - start < 35_000, `took ${Date.now() - start} ms`);
  for (const { states } of peers)
    assert.deepEqual(states, ["disconnected/disconnected", "failed/failed"]);
});
