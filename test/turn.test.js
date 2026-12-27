"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { account, createTurnServer } = require("./fixtures/turn-server");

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
  const { url, stats } = await createTurnServer(t);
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

test("the case of a server URL does not matter", { timeout: 60000 }, async (t) => {
  const { url, stats } = await createTurnServer(t);
  const mixed = `${url.replace("turn:", "TuRn:").split("?")[0]}?TransPort=UDP`;
  const servers = { iceServers: [{ urls: mixed, ...account }], iceTransportPolicy: "relay" };
  const relayed = async (peer) => /typ relay/.test((await describe(peer)).sdp);

  const constructed = createPeer(t, mixed);
  constructed.createDataChannel("constructor");
  assert.equal(await relayed(constructed), true);
  assert.equal(constructed.getConfiguration().iceServers[0].urls[0], mixed);

  const configured = new RTCPeerConnection();
  t.after(() => configured.close());
  configured.setConfiguration(servers);
  configured.createDataChannel("configuration");
  assert.equal(await relayed(configured), true);
  assert.equal(stats.allocations, 2);

  // A restart gathers with the servers of the time.
  const restarted = new RTCPeerConnection();
  t.after(() => restarted.close());
  const answerer = new RTCPeerConnection();
  t.after(() => answerer.close());
  const channel = restarted.createDataChannel("restart");
  const opened = once(channel, "open");
  await answerer.setRemoteDescription(await describe(restarted));
  await restarted.setRemoteDescription(await describe(answerer));
  await opened;
  restarted.setConfiguration(servers);
  restarted.restartIce();
  const relay = new Promise((resolve) => {
    restarted.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate?.type === "relay") resolve();
    });
  });
  await restarted.setLocalDescription();
  await relay;
});

test("a TURN server that rejects the password yields no candidates", {
  timeout: 60000,
}, async (t) => {
  const { url, stats } = await createTurnServer(t);
  const peer = createPeer(t, url, { ...account, credential: "wrong" });
  peer.createDataChannel("rejected");
  const { sdp } = await describe(peer);
  assert.doesNotMatch(sdp, /^a=candidate:/m);
  assert.equal(stats.allocations, 0);
  assert.ok(stats.rejected > 0);
});
