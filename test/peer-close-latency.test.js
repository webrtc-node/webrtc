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

// Passes the packets between two peers on after `delayMs`. `onPacket` sees each
// packet with the peer it goes to.
async function connectWithDelay(t, local, remote, delayMs, onPacket) {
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
      onPacket?.(peer, packet);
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

test("closing a peer always ends its DTLS connection", { timeout: 30_000 }, async (t) => {
  // Browsers only close their channels when they receive the closing alert.
  const DTLS_ALERT = 21;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      const local = new RTCPeerConnection();
      const remote = new RTCPeerConnection();
      t.after(() => {
        local.close();
        remote.close();
      });
      const channel = local.createDataChannel("channel");
      const opened = once(channel, "open");
      const alerted = new Promise((resolve) => {
        const onPacket = (receiver, packet) => {
          if (receiver === remote && packet[0] === DTLS_ALERT) resolve();
        };
        connectWithDelay(t, local, remote, 5, onPacket);
      });
      await opened;
      local.close();
      await alerted;
    }),
  );
});

test("closing a peer is quick while the remote peer still sends", {
  timeout: 30_000,
}, async (t) => {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    local.close();
    remote.close();
  });
  const message = Buffer.alloc(8000);
  const announced = once(remote, "datachannel");
  const channel = local.createDataChannel("channel");
  let received = 0;
  const flowing = new Promise((resolve) => {
    channel.onmessage = () => {
      received += 1;
      if (received === 500) resolve();
    };
  });
  await connectWithDelay(t, local, remote, 40);
  const [{ channel: sender }] = await announced;
  const timer = setInterval(() => {
    while (sender.readyState === "open" && sender.bufferedAmount < 500_000) sender.send(message);
  }, 1);
  t.after(() => clearInterval(timer));
  await flowing;

  const closed = once(sender, "close");
  const started = performance.now();
  local.close();
  await closed;
  const elapsed = performance.now() - started;
  // The time limit for closing is 5 seconds.
  assert.ok(elapsed < 4000, `Closing took ${Math.round(elapsed)} ms`);
});
