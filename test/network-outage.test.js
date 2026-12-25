"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

// Forwards datagrams between two peers that only know the relay's addresses.
async function createRelay(t) {
  const relay = { connected: true };
  const sides = [dgram.createSocket("udp4"), dgram.createSocket("udp4")];
  sides.forEach((socket, index) => {
    socket.on("message", (data, { address, port }) => {
      socket.peer = { address, port };
      const other = sides[1 - index];
      if (relay.connected && other.peer) other.send(data, other.peer.port, other.peer.address);
    });
    socket.bind(0, "127.0.0.1");
  });
  t.after(() => {
    for (const socket of sides) socket.close();
  });
  await Promise.all(sides.map((socket) => once(socket, "listening")));
  relay.ports = sides.map((socket) => socket.address().port);
  return relay;
}

async function describe(peer, relayPort) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  const { type, sdp } = peer.localDescription;
  const candidate = `a=candidate:1 1 UDP 2122260223 127.0.0.1 ${relayPort} typ host\r\n`;
  const lines = sdp.replace(/a=candidate:.*\r\n/g, "");
  return { type, sdp: lines.replace(/a=end-of-candidates\r\n|$/, `${candidate}$&`) };
}

test("a connection with data in flight survives a network outage", async (t) => {
  const relay = await createRelay(t);
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  const channel = caller.createDataChannel("outage");
  const received = [];
  const incoming = once(callee, "datachannel").then(([{ channel: remote }]) => {
    remote.onmessage = ({ data }) => received.push(data);
    return remote;
  });
  await callee.setRemoteDescription(await describe(caller, relay.ports[1]));
  await caller.setRemoteDescription(await describe(callee, relay.ports[0]));
  await Promise.all([once(channel, "open"), incoming]);

  // Five unanswered SCTP retransmissions take 12.6 seconds. ICE consent lasts for 30.
  relay.connected = false;
  channel.send("during outage");
  await delay(14000);
  assert.deepEqual(received, []);
  assert.notEqual(caller.connectionState, "failed");
  relay.connected = true;
  channel.send("after outage");
  // The next SCTP retransmission can be many seconds away, more on a busy machine.
  const deadline = Date.now() + 30_000;
  while (received.length < 2 && Date.now() < deadline) await delay(50);
  assert.deepEqual(received, ["during outage", "after outage"]);
  assert.equal(channel.readyState, "open");
});
