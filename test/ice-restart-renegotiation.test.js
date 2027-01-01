"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  gathered,
  negotiated,
  opened,
  ufrag,
} = require("./fixtures/peers");

async function connect(t) {
  const peers = connectedPeers(t);
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  await Promise.all(peers.map(gathered));
  return { peers, channels };
}

// Both descriptions name the generation that carries the connection.
async function usesSignaledGeneration([local, remote]) {
  const ice = local.sctp.transport.iceTransport;
  const signaled = [ufrag(local.localDescription), ufrag(local.remoteDescription)];
  assert.equal(signaled[0], ufrag(remote.remoteDescription));
  assert.equal(signaled[1], ufrag(remote.localDescription));
  const selected = () => {
    const pair = ice.getSelectedCandidatePair();
    return [pair?.local.usernameFragment, pair?.remote.usernameFragment];
  };
  while (selected().join() !== signaled.join())
    await new Promise((resolve) =>
      ice.addEventListener("selectedcandidatepairchange", resolve, { once: true }),
    );
}

test("an answer that ignores an ICE restart leaves the old generation in the description", {
  timeout: 15_000,
}, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  const before = ufrag(local.localDescription);
  local.restartIce();
  await local.setLocalDescription();
  assert.notEqual(ufrag(local.localDescription), before);
  await local.setRemoteDescription(remote.localDescription);
  assert.equal(ufrag(local.localDescription), before);
  assert.match(local.localDescription.sdp, /^a=candidate:/m);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

test("a second offer with an ICE restart replaces the first", { timeout: 15_000 }, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  local.restartIce();
  await local.setLocalDescription();
  local.restartIce();
  await exchange(local, remote);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

test("ICE restarts after a replaced offer", { timeout: 15_000 }, async (t) => {
  const { peers, channels } = await connect(t);
  const [local, remote] = peers;
  local.createDataChannel("one");
  await local.setLocalDescription();
  local.createDataChannel("two");
  await exchange(local, remote);
  remote.restartIce();
  await exchange(remote, local);
  await usesSignaledGeneration(peers);
  await exchangeMessages(channels);
});

for (const both of [false, true]) {
  test(`a remote ${both ? "restart" : "offer"} replaces a local ICE restart`, {
    timeout: 15_000,
  }, async (t) => {
    const { peers, channels } = await connect(t);
    const [local, remote] = peers;
    local.restartIce();
    if (both) remote.restartIce();
    await Promise.all(peers.map((peer) => peer.setLocalDescription()));
    await local.setRemoteDescription(remote.localDescription);
    await local.setLocalDescription();
    await remote.setRemoteDescription(local.localDescription);
    await usesSignaledGeneration(peers);
    // The restart that was rolled back is still wanted.
    await exchange(local, remote);
    await usesSignaledGeneration(peers);
    await exchangeMessages(channels);
  });
}

test("an offer after the rollback of a second restart keeps the negotiated credentials", {
  timeout: 15_000,
}, async (t) => {
  const withoutCandidates = ({ type, sdp }) => ({
    type,
    sdp: sdp.replace(/a=(candidate:.*|end-of-candidates)\r\n/g, ""),
  });
  const { peers } = await connect(t);
  const [offerer, answerer] = peers;
  // Without candidates, the restart is negotiated but does not connect.
  for (const peer of peers) peer.addIceCandidate = async () => {};
  offerer.restartIce();
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(withoutCandidates(offerer.localDescription));
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(withoutCandidates(answerer.localDescription));
  const agreed = ufrag(answerer.localDescription);

  answerer.restartIce();
  await answerer.setLocalDescription();
  await answerer.setLocalDescription({ type: "rollback" });
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(withoutCandidates(offerer.localDescription));
  const answer = await answerer.createAnswer();
  assert.equal(ufrag(answer), agreed);
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(withoutCandidates(answerer.localDescription));
  assert.equal(offerer.signalingState, "stable");
});

test("a rolled-back ICE restart reports the candidates of the restart that it interrupted", {
  timeout: 15_000,
}, async (t) => {
  const { peers } = await connect(t);
  const [local, remote] = peers;
  local.restartIce();
  // As if JavaScript was busy from here until after the rollback.
  const events = [];
  local._handleNativeEvent = (event) => events.push(event);
  await exchange(local, remote);
  const generation = ufrag(local.localDescription);
  while (!events.some(({ state }) => state === "complete"))
    await new Promise((resolve) => setImmediate(resolve));
  local.restartIce();
  await local.setLocalDescription();
  await local.setLocalDescription({ type: "rollback" });

  const reported = [];
  const done = new Promise((resolve) => {
    local.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) reported.push(candidate);
      else resolve();
    });
  });
  delete local._handleNativeEvent;
  for (const event of events) local._handleNativeEvent(event);
  await done;
  assert.ok(reported.some(({ candidate }) => candidate));
  for (const { usernameFragment } of reported) assert.equal(usernameFragment, generation);
  assert.match(local.localDescription.sdp, /^a=candidate:/m);
});

// Peers whose candidates wait until the test delivers them, so that no restart can connect before.
async function connectHoldingCandidates(t) {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  let held = null;
  for (const [from, to] of [peers, peers.toReversed()]) {
    from.addEventListener("icecandidate", ({ candidate }) => {
      if (!candidate) return;
      const deliver = () => to.addIceCandidate(candidate).catch(() => {});
      if (held) held.push(deliver);
      else deliver();
    });
  }
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  await Promise.all(peers.map(gathered));
  held = [];
  const release = () => {
    for (const deliver of held) deliver();
    held = null;
  };
  return { peers, channels, release };
}

const withoutCandidates = ({ type, sdp }) => ({
  type,
  sdp: sdp.replace(/^a=(?:candidate:|end-of-candidates).*\r\n/gm, ""),
});

const rolledBack = {
  "a local ICE restart": async ([local]) => {
    local.restartIce();
    await local.setLocalDescription();
    await local.setLocalDescription({ type: "rollback" });
  },
  "a remote ICE restart": async ([local, remote]) => {
    remote.restartIce();
    await remote.setLocalDescription();
    await local.setRemoteDescription(withoutCandidates(remote.localDescription));
    await Promise.all([
      local.setRemoteDescription({ type: "rollback" }),
      remote.setLocalDescription({ type: "rollback" }),
    ]);
  },
  "a remote offer": async ([local, remote]) => {
    remote.createDataChannel("another");
    await remote.setLocalDescription();
    await local.setRemoteDescription(withoutCandidates(remote.localDescription));
    await Promise.all([
      local.setRemoteDescription({ type: "rollback" }),
      remote.setLocalDescription({ type: "rollback" }),
    ]);
  },
};

for (const [name, roll] of Object.entries(rolledBack)) {
  test(`${name} that is rolled back does not end a negotiated ICE restart`, {
    timeout: 15_000,
  }, async (t) => {
    const { peers, channels, release } = await connectHoldingCandidates(t);
    const [local, remote] = peers;
    local.restartIce();
    await local.setLocalDescription();
    await remote.setRemoteDescription(withoutCandidates(local.localDescription));
    await remote.setLocalDescription();
    await local.setRemoteDescription(withoutCandidates(remote.localDescription));
    const generation = ufrag(local.localDescription);

    await roll(peers);
    await roll(peers.toReversed());
    release();

    assert.equal(ufrag(local.localDescription), generation);
    await usesSignaledGeneration(peers);
    await usesSignaledGeneration(peers.toReversed());
    await exchangeMessages(channels);
  });
}
