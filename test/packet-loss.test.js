"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const { createRelay, describe } = require("./fixtures/relay");

// RFC 7983: a STUN message starts with 0 to 3, DTLS application data with 23.
const isStun = (data) => data[0] < 4;
const isData = (data) => data[0] === 23;
// Encryption hides the chunks, but only the messages of these tests are this long.
const isMessage = (data) => data.length > 900;
const message = (character) => character.repeat(900);

async function connect(t, configurations) {
  const relay = await createRelay(t);
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  const channels = [];
  for (const [id, configuration] of configurations.entries()) {
    const init = { negotiated: true, id, ...configuration };
    channels.push([caller, callee].map((peer) => peer.createDataChannel(`${id}`, init)));
  }
  const opened = channels.flat().map((channel) => once(channel, "open"));
  await callee.setRemoteDescription(await describe(caller, relay.ports[1]));
  await caller.setRemoteDescription(await describe(callee, relay.ports[0]));
  await Promise.all(opened);
  return { relay, caller, callee, channels };
}

// Drops the first datagrams from the first peer that match, once each.
function loseOnce(relay, ...matches) {
  relay.lose = (data, side) => {
    if (side !== 0 || !isData(data) || !matches[0]?.(data)) return false;
    matches.shift();
    return true;
  };
  return matches;
}

async function closedWithin(channel, milliseconds) {
  const deadline = Date.now() + milliseconds;
  while (channel.readyState !== "closed" && Date.now() < deadline) await delay(20);
  return channel.readyState === "closed";
}

// Peers in one process recognize each other's unchanged descriptions.
async function connectUnchanged(t, configuration) {
  const relay = await createRelay(t);
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const init = { negotiated: true, id: 0, ...configuration };
  const channels = peers.map((peer) => peer.createDataChannel("unchanged", init));
  const opened = channels.map((channel) => once(channel, "open"));
  for (const [from, to] of [peers, peers.toReversed()]) {
    await from.setLocalDescription();
    assert.doesNotMatch(from.localDescription.sdp, /a=candidate:/);
    await to.setRemoteDescription(from.localDescription);
  }
  for (const [side, peer] of peers.entries()) {
    const candidate = `candidate:1 1 UDP 2122260223 127.0.0.1 ${relay.ports[side]} typ host`;
    await peer.addIceCandidate({ candidate, sdpMid: "0" });
  }
  await Promise.all(opened);
  return { relay, channels };
}

test("a partially reliable channel closes without its lost messages", async (t) => {
  const { relay, channels } = await connectUnchanged(t, { maxRetransmits: 0 });
  const [closing, remote] = channels;
  const lost = loseOnce(relay, isMessage);
  closing.send(message("1"));
  closing.close();

  assert.ok(await closedWithin(closing, 10_000), "the closing side waited for the message");
  assert.ok(await closedWithin(remote, 10_000), "the other side stayed open");
  assert.equal(lost.length, 0);
});

test("a close is not an error while ICE misses responses", async (t) => {
  const { relay, caller, channels } = await connect(t, [{}]);
  const [[local, remote]] = channels;
  const errors = [];
  local.onerror = ({ error }) => errors.push(error.message);

  relay.lose = isStun;
  while (caller.iceConnectionState !== "disconnected") {
    await once(caller, "iceconnectionstatechange");
  }
  remote.close();

  assert.ok(await closedWithin(local, 10_000));
  assert.deepEqual(errors, []);
});
