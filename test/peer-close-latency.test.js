"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

async function relaySocket(t) {
  const socket = dgram.createSocket("udp4");
  socket.bind(0);
  await once(socket, "listening");
  t.after(() => socket.close());
  return socket;
}

// Passes the packets between two peers on after `delayMs`.
async function connectWithDelay(t, local, remote, delayMs) {
  // One socket stands in for each peer.
  const sockets = new Map([
    [local, await relaySocket(t)],
    [remote, await relaySocket(t)],
  ]);
  const addresses = new Map();
  let ended = false;
  t.after(() => {
    ended = true;
  });
  for (const [peer, other] of [
    [local, remote],
    [remote, local],
  ]) {
    sockets.get(peer).on("message", (packet) => {
      setTimeout(() => {
        const address = addresses.get(peer);
        if (address && !ended) sockets.get(other).send(packet, address.port, address.host);
      }, delayMs);
    });
    peer.onicecandidate = ({ candidate }) => {
      const fields = candidate?.candidate.split(" ");
      if (!fields || addresses.has(peer) || !/^\d+(\.\d+){3}$/.test(fields[4])) return;
      addresses.set(peer, { host: fields[4], port: Number(fields[5]) });
      fields[5] = String(sockets.get(peer).address().port);
      other.addIceCandidate({ ...candidate.toJSON(), candidate: fields.join(" ") });
    };
  }
  // Candidates only arrive through the handlers above.
  const withoutCandidates = ({ type, sdp }) => ({
    type,
    sdp: sdp.replace(/^a=(candidate:.*|end-of-candidates)\r\n/gm, ""),
  });
  await local.setLocalDescription();
  await remote.setRemoteDescription(withoutCandidates(local.localDescription));
  await remote.setLocalDescription();
  await local.setRemoteDescription(withoutCandidates(remote.localDescription));
}

test("closing a peer reports an error on every remote channel over a slow network", {
  timeout: 30_000,
}, async (t) => {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    local.close();
    remote.close();
  });
  const count = 10;
  const channels = [];
  const announced = new Promise((resolve) => {
    remote.ondatachannel = ({ channel }) => {
      if (channels.push(channel) === count) resolve();
    };
  });
  for (let index = 0; index < count; index++) local.createDataChannel(`channel ${index}`);
  await connectWithDelay(t, local, remote, 40);
  await announced;

  const events = channels.map((channel) => {
    const seen = [];
    channel.onerror = () => seen.push("error");
    channel.onclose = () => seen.push("close");
    return seen;
  });
  const closed = Promise.all(channels.map((channel) => once(channel, "close")));
  local.close();
  await closed;
  assert.deepEqual(events, Array(count).fill(["error", "close"]));
});
