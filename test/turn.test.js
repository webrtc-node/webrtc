"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { createTurnServer } = require("./fixtures/turn-server");

const account = { username: "user", credential: "secret" };

function createPeer(t, url, credentials = account) {
  const peer = new RTCPeerConnection({
    iceTransportPolicy: "relay",
    iceServers: [{ urls: url, ...credentials }],
  });
  t.after(() => peer.close());
  return peer;
}

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

test("peers that only use relays exchange data through a TURN server", {
  timeout: 60000,
}, async (t) => {
  const { url, stats } = await createTurnServer(t, account);
  const caller = createPeer(t, url);
  const callee = createPeer(t, url);
  const channel = caller.createDataChannel("relay");
  channel.binaryType = "arraybuffer";
  callee.ondatachannel = ({ channel: remote }) => {
    remote.binaryType = "arraybuffer";
    remote.onmessage = ({ data }) => remote.send(data);
  };
  const opened = once(channel, "open");
  await callee.setRemoteDescription(await describe(caller));
  await caller.setRemoteDescription(await describe(callee));
  await opened;

  const { local, remote } = caller.sctp.transport.iceTransport.getSelectedCandidatePair();
  assert.equal(local.type, "relay");
  assert.equal(remote.type, "relay");
  // Large enough for many packets in both directions.
  const sent = Uint8Array.from({ length: 200000 }, (_, index) => index % 251);
  const echoed = once(channel, "message");
  channel.send(sent);
  const [{ data }] = await echoed;
  assert.deepEqual(new Uint8Array(data), sent);
  assert.equal(stats.allocations, 2);
  assert.ok(stats.relayed > 200, `${stats.relayed} datagrams were relayed`);
});

test("a TURN server that rejects the password yields no candidates", {
  timeout: 60000,
}, async (t) => {
  const { url, stats } = await createTurnServer(t, account);
  const peer = createPeer(t, url, { ...account, credential: "wrong" });
  peer.createDataChannel("rejected");
  const { sdp } = await describe(peer);
  assert.doesNotMatch(sdp, /^a=candidate:/m);
  assert.equal(stats.allocations, 0);
  assert.ok(stats.rejected > 0);
});
