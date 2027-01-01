"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

function peer(t, configuration) {
  const pc = new RTCPeerConnection(configuration);
  t.after(() => pc.close());
  pc.log = [];
  pc.candidates = [];
  pc.addEventListener("icegatheringstatechange", () => pc.log.push(pc.iceGatheringState));
  pc.addEventListener("icecandidate", ({ candidate }) => {
    if (candidate?.candidate) pc.candidates.push(candidate);
    pc.log.push(candidate === null ? "null" : candidate.candidate ? "candidate" : "end");
  });
  return pc;
}

async function gathered(pc) {
  while (pc.iceGatheringState !== "complete") await once(pc, "icegatheringstatechange");
  // The null candidate follows the state change in the same task.
  await new Promise((resolve) => setImmediate(resolve));
}

const withoutCandidates = ({ type, sdp }) => ({
  type,
  sdp: sdp.replace(/a=(candidate:.*|end-of-candidates)\r\n/g, ""),
});

function connected(channel) {
  return channel.readyState === "open" ? undefined : once(channel, "open");
}

async function trickle(from, to) {
  for (const candidate of from.candidates) await to.addIceCandidate(candidate);
}

test("an offer after a rolled-back initial offer gathers again and connects", {
  timeout: 15000,
}, async (t) => {
  const offerer = peer(t);
  const answerer = peer(t);
  const channel = offerer.createDataChannel("again");
  await offerer.setLocalDescription();
  await gathered(offerer);
  const events = offerer.log.splice(0);
  assert.equal(events[0], "gathering");
  assert.ok(events.includes("candidate"));

  await offerer.setLocalDescription({ type: "rollback" });
  assert.equal(offerer.iceGatheringState, "new");
  assert.deepEqual(offerer.log.splice(0), ["new"]);

  offerer.candidates = [];
  offerer.restartIce();
  await offerer.setLocalDescription(await offerer.createOffer({ iceRestart: true }));
  await gathered(offerer);
  assert.deepEqual(offerer.log, events);
  const { usernameFragment } = offerer.candidates[0];
  assert.ok(offerer.localDescription.sdp.includes(`a=ice-ufrag:${usernameFragment}\r\n`));

  await answerer.setRemoteDescription(withoutCandidates(offerer.localDescription));
  await answerer.setLocalDescription();
  await gathered(answerer);
  await offerer.setRemoteDescription(withoutCandidates(answerer.localDescription));
  await Promise.all([trickle(offerer, answerer), trickle(answerer, offerer)]);
  await connected(channel);
});

test("a peer that yields to a colliding offer signals its candidates again", {
  timeout: 15000,
}, async (t) => {
  const polite = peer(t);
  const impolite = peer(t);
  const options = { negotiated: true, id: 0 };
  const channel = polite.createDataChannel("collision", options);
  impolite.createDataChannel("collision", options);
  await Promise.all([polite.setLocalDescription(), impolite.setLocalDescription()]);
  await Promise.all([gathered(polite), gathered(impolite)]);

  polite.log = [];
  polite.candidates = [];
  await polite.setRemoteDescription(withoutCandidates(impolite.localDescription));
  assert.deepEqual(polite.log.splice(0), ["new"]);
  await polite.setLocalDescription();
  await gathered(polite);
  assert.equal(polite.log[0], "gathering");
  assert.equal(polite.log.at(-1), "null");
  assert.ok(polite.candidates.length > 0);

  await impolite.setRemoteDescription(withoutCandidates(polite.localDescription));
  await Promise.all([trickle(polite, impolite), trickle(impolite, polite)]);
  await connected(channel);
});

test("a rolled-back initial offer can be applied again", { timeout: 15000 }, async (t) => {
  const offerer = peer(t);
  const answerer = peer(t);
  const channel = offerer.createDataChannel("same offer");
  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await gathered(offerer);
  await offerer.setLocalDescription({ type: "rollback" });
  offerer.candidates = [];
  await offerer.setLocalDescription(offer);
  await gathered(offerer);

  // The remote peer got the offer as it was created.
  await answerer.setRemoteDescription(offer);
  await answerer.setLocalDescription();
  await gathered(answerer);
  await offerer.setRemoteDescription(withoutCandidates(answerer.localDescription));
  await Promise.all([trickle(offerer, answerer), trickle(answerer, offerer)]);
  await connected(channel);
});

for (const order of ["before", "after"]) {
  test(`a configuration set ${order} the rollback of the initial offer applies to the next one`, {
    timeout: 15000,
  }, async (t) => {
    const pc = peer(t);
    pc.createDataChannel("configuration");
    await pc.setLocalDescription();
    await gathered(pc);
    assert.ok(pc.candidates.length > 0);
    const [{ usernameFragment }] = pc.candidates;
    pc.candidates = [];

    const relayOnly = { ...pc.getConfiguration(), iceTransportPolicy: "relay" };
    if (order === "before") pc.setConfiguration(relayOnly);
    await pc.setLocalDescription({ type: "rollback" });
    if (order === "after") pc.setConfiguration(relayOnly);
    await pc.setLocalDescription();
    await gathered(pc);
    // There is no relay server, and host candidates are not allowed.
    assert.deepEqual(pc.candidates, []);
    assert.doesNotMatch(pc.localDescription.sdp, /a=candidate:/);
    assert.ok(!pc.localDescription.sdp.includes(`a=ice-ufrag:${usernameFragment}`));
  });
}

test("a rollback during gathering discards it, and the next offer gathers again", {
  timeout: 15000,
}, async (t) => {
  // This server never answers, so gathering is still in progress at the rollback.
  const server = dgram.createSocket("udp4");
  t.after(() => server.close());
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  const pc = peer(t, { iceServers: [{ urls: `stun:127.0.0.1:${server.address().port}` }] });
  pc.createDataChannel("in-progress");
  await pc.setLocalDescription();
  while (pc.iceGatheringState !== "gathering") await once(pc, "icegatheringstatechange");
  await pc.setLocalDescription({ type: "rollback" });
  pc.log = [];
  pc.candidates = [];
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(pc.log, []);
  assert.equal(pc.iceGatheringState, "new");

  await pc.setLocalDescription();
  while (!pc.candidates.length) await once(pc, "icecandidate");
  assert.equal(pc.log[0], "gathering");
  assert.equal(pc.iceGatheringState, "gathering");
});

// Native reports events from another thread, so they can arrive after both rollbacks.
test("late candidates of two rolled-back offers are not signaled", {
  timeout: 15000,
}, async (t) => {
  const pc = peer(t);
  pc.createDataChannel("rollback");
  const held = [];
  pc._handleNativeEvent = (event) => held.push(event);
  pc._handleNativeEventBatch = (events) => held.push(...events);
  for (let round = 0; round < 2; round++) {
    const from = held.length;
    await pc.setLocalDescription();
    while (!held.slice(from).some((event) => event.type === "localcandidate")) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await pc.setLocalDescription({ type: "rollback" });
  }
  while (held.filter((event) => event.state === "stable").length < 2) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  delete pc._handleNativeEvent;
  delete pc._handleNativeEventBatch;
  for (const event of held) pc._handleNativeEvent(event);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pc.candidates, []);

  await pc.setLocalDescription();
  await gathered(pc);
  assert.ok(pc.candidates.length > 0);
});
