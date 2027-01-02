"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setImmediate: nextImmediate } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  negotiated,
  opened,
} = require("./fixtures/peers");

async function connect(t) {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    local.close();
    remote.close();
  });
  local.onicecandidate = ({ candidate }) => candidate && remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => candidate && local.addIceCandidate(candidate);
  const first = local.createDataChannel("first");
  const opened = Promise.all([once(first, "open"), once(remote, "datachannel")]);
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription();
  await local.setRemoteDescription(remote.localDescription);
  await opened;
  return { local, remote };
}

async function createChannel(local, remote, label) {
  const announced = once(remote, "datachannel");
  const channel = local.createDataChannel(label);
  const [event] = await announced;
  return [channel, event.channel];
}

// Sends messages on a channel that reuses the stream of `old` while `old` closes.
// Returns the messages, or null if the new channel got another stream.
async function replaceChannel(local, remote) {
  const [old, remoteOld] = await createChannel(local, remote, "old");
  if (old.readyState !== "open") await once(old, "open");

  // The remote close frees the stream shortly before `old` reports its close.
  // Watching the native channel finds that moment on machines of any speed.
  remoteOld.close();
  while (!old._native.isClosed) await nextImmediate();
  const [next, remoteNext] = await createChannel(local, remote, "next");
  const received = [];
  next.onmessage = ({ data }) => received.push(data);
  try {
    if (next.id !== remoteOld.id || old.readyState !== "open") return null;
    old.close();
    for (let sent = 0; sent < 50; sent++) {
      remoteNext.send(String(sent));
      await nextImmediate();
    }
    const signal = AbortSignal.timeout(5000);
    while (received.length < 50) await once(next, "message", { signal });
    return received;
  } finally {
    next.close();
    await once(next, "close");
  }
}

test("closing a channel the remote peer closed keeps the messages of its successor", {
  timeout: 30_000,
}, async (t) => {
  const { local, remote } = await connect(t);
  const expected = Array.from({ length: 50 }, (_, index) => String(index));
  // A busy machine often misses the short moment in which the stream is free.
  let reused = 0;
  for (let attempts = 0; attempts < 250 && reused < 25; attempts++) {
    const received = await replaceChannel(local, remote);
    if (!received) continue;
    assert.deepEqual(received, expected);
    reused++;
  }
  assert.ok(reused >= 5, `the stream was reused only ${reused} times`);
});

// The remote peer resets the stream only after its own channel closed, so that reset
// arrives when the next channel already uses the id.
test("a negotiated channel can take the id of a channel that just closed", {
  timeout: 30_000,
}, async (t) => {
  const peers = connectedPeers(t);
  let channels = negotiated(peers, 5);
  await exchange(...peers);
  await opened(channels);
  for (let round = 0; round < 40; round++) {
    const next = channels.map(async (channel, index) => {
      await once(channel, "close");
      return peers[index].createDataChannel("next", { negotiated: true, id: 5 });
    });
    channels[0].close();
    if (round % 2) channels[1].close();
    channels = await Promise.all(next);
    await opened(channels);
    await exchangeMessages(channels);
    await nextImmediate();
    for (const channel of channels) assert.equal(channel.readyState, "open", `round ${round}`);
  }
});

test("a negotiated channel replaces one that closed before the peers connected", {
  timeout: 30_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const [first] = negotiated([peers[0]], 5);
  first.close();
  await once(first, "close");
  const channels = negotiated(peers, 5);
  await exchange(...peers);
  await opened(channels);
  await exchangeMessages(channels);
});

// Nothing answers the stream reset of a channel that the remote peer never had.
test("a negotiated channel can take an id that only one peer used before", {
  timeout: 30_000,
}, async (t) => {
  const peers = connectedPeers(t);
  const base = negotiated(peers);
  await exchange(...peers);
  await opened(base);

  for (const id of [5, 6]) {
    const [alone] = negotiated([peers[0]], id);
    await opened([alone]);
    alone.close();
    await once(alone, "close");
    // The reset arrives before these, so it can't close the next channel.
    await exchangeMessages(base);
    const channels = negotiated(peers, id);
    await opened(channels);
    const received = [];
    channels[0].onmessage = ({ data }) => received.push(data);
    const expected = Array.from({ length: 50 }, (_, index) => String(index));
    for (const data of expected) channels[1].send(data);
    await exchangeMessages([channels[0], channels[1]]);
    while (received.length < expected.length + 1) await once(channels[0], "message");
    assert.deepEqual(received, [...expected, "message"]);
    // The id is free again on both sides.
    channels[1].close();
    await once(channels[0], "close");
  }
});
