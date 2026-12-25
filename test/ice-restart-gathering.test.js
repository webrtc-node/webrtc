"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { connectedPeers, exchange, negotiated, opened, ufrag } = require("./fixtures/peers");

test("an ICE restart during gathering reports each state once", { timeout: 15_000 }, async (t) => {
  // This server never answers, so gathering is still in progress at the restart.
  const server = dgram.createSocket("udp4");
  t.after(() => server.close());
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  const peers = connectedPeers(t, {
    iceServers: [{ urls: `stun:127.0.0.1:${server.address().port}` }],
  });
  const [local, remote] = peers;
  const states = [];
  local.addEventListener("icegatheringstatechange", () => states.push(local.iceGatheringState));
  const channels = negotiated(peers);
  await exchange(local, remote);
  await opened(channels);
  assert.deepEqual(states, ["gathering"]);
  const before = ufrag(local.localDescription);

  local.restartIce();
  await local.setLocalDescription();
  while (!/^a=candidate:/m.test(local.localDescription.sdp)) await once(local, "icecandidate");
  assert.notEqual(ufrag(local.localDescription), before);
  assert.deepEqual(states, ["gathering"]);

  await local.setLocalDescription({ type: "rollback" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ufrag(local.localDescription), before);
  assert.equal(local.iceGatheringState, "gathering");
  assert.deepEqual(states, ["gathering"]);
});

test("rolling back an early ICE restart reports the interrupted gathering", {
  timeout: 15_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const states = [];
  const candidates = [];
  local.addEventListener("icegatheringstatechange", () => states.push(local.iceGatheringState));
  local.addEventListener("icecandidate", ({ candidate }) => {
    if (candidate?.candidate) candidates.push(candidate.usernameFragment);
  });
  negotiated(peers);
  await exchange(local, remote);
  const before = ufrag(local.localDescription);
  local.restartIce();
  await local.setLocalDescription();
  while (candidates.at(-1) !== ufrag(local.localDescription)) await once(local, "icecandidate");
  await local.setLocalDescription({ type: "rollback" });
  while (local.iceGatheringState !== "complete") await once(local, "icegatheringstatechange");
  // How far each generation got before the rollback varies.
  assert.ok(!states.some((state, index) => state === states[index - 1]), states.join());
  assert.ok(candidates.includes(before));
  assert.equal(ufrag(local.localDescription), before);
});
