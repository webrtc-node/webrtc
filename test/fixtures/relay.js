"use strict";

const dgram = require("node:dgram");
const { once } = require("node:events");

// Forwards datagrams between two peers that only know the relay's addresses.
// Side 0 receives from the first peer. `lose(data, side)` can drop a datagram, and
// `delay` holds each one back for that many milliseconds.
async function createRelay(t) {
  const relay = { connected: true, delay: 0, lose: () => false };
  let closed = false;
  // The default buffer of Windows holds 64 KB, which is less than one burst of a large message.
  const options = { type: "udp4", recvBufferSize: 1 << 20 };
  const sides = [dgram.createSocket(options), dgram.createSocket(options)];
  sides.forEach((socket, index) => {
    socket.on("message", (data, { address, port }) => {
      socket.peer = { address, port };
      const other = sides[1 - index];
      if (!relay.connected || !other.peer || relay.lose(data, index)) return;
      const forward = () => {
        if (!closed) other.send(data, other.peer.port, other.peer.address);
      };
      if (relay.delay) setTimeout(forward, relay.delay);
      else forward();
    });
    socket.bind(0, "127.0.0.1");
  });
  t.after(() => {
    closed = true;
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

module.exports = { createRelay, describe };
