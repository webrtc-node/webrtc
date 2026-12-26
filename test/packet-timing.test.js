"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

/** Connects two peers through a UDP relay that can delay packets and reports each one. */
async function connect(t) {
  const link = { delay: 0, onpacket() {} };
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  const sockets = [dgram.createSocket("udp4"), dgram.createSocket("udp4")];
  let closed = false;
  t.after(() => {
    closed = true;
    offerer.close();
    answerer.close();
    for (const socket of sockets) socket.close();
  });
  for (const socket of sockets) {
    socket.bind(0, "127.0.0.1");
    await once(socket, "listening");
  }
  // sockets[0] talks to the offerer, sockets[1] to the answerer.
  const remotes = [];
  for (const [side, socket] of sockets.entries()) {
    socket.on("message", (packet, { address, port }) => {
      if (side === 0) remotes[0] = { address, port };
      const to = 1 - side;
      link.onpacket(side === 0 ? "offerer" : "answerer", packet);
      const forward = () => {
        if (remotes[to] && !closed) sockets[to].send(packet, remotes[to].port, remotes[to].address);
      };
      if (link.delay) setTimeout(forward, link.delay);
      else forward();
    });
  }
  answerer.onicecandidate = ({ candidate }) => {
    if (!candidate?.candidate || remotes[1]) return;
    const fields = candidate.candidate.split(" ");
    if (fields[2].toLowerCase() !== "udp" || !fields[4].includes(".")) return;
    // The peer listens on loopback too. A loopback socket cannot reach another address on Windows.
    remotes[1] = { address: "127.0.0.1", port: Number(fields[5]) };
    fields[4] = "127.0.0.1";
    fields[5] = String(sockets[0].address().port);
    offerer.addIceCandidate({ ...candidate.toJSON(), candidate: fields.join(" ") });
  };

  const channel = offerer.createDataChannel("first");
  const opened = once(channel, "open");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  // The candidates in the description would bypass the relay.
  const sdp = answerer.localDescription.sdp.replace(/^a=candidate:.*\r\n/gm, "");
  await offerer.setRemoteDescription({ type: "answer", sdp });
  await opened;
  return { link, offerer, answerer, channel };
}

const isData = (packet) => packet[0] === 23; // DTLS application data

// Nobody listens for the channel at the answerer. Otherwise the offerer would wait for
// the announcement, because both peers are in one process.
test("a channel opens without waiting for the answer of the peer", {
  timeout: 20_000,
}, async (t) => {
  const { link, offerer } = await connect(t);
  link.delay = 500;
  const started = performance.now();
  const channel = offerer.createDataChannel("second");
  assert.equal(channel.readyState, "connecting");
  await once(channel, "open");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `the channel opened after ${elapsed.toFixed()} ms`);
});

test("a message that empties the send queue is acknowledged at once", {
  timeout: 20_000,
}, async (t) => {
  const { link, channel } = await connect(t);
  const times = [];
  for (let i = 0; i < 9; i++) {
    await delay(100);
    times.push(
      await new Promise((resolve) => {
        let sent;
        link.onpacket = (from, packet) => {
          if (!isData(packet)) return;
          if (from === "offerer") sent ??= performance.now();
          else if (sent) resolve(performance.now() - sent);
        };
        channel.send("lone");
      }),
    );
  }
  times.sort((a, b) => a - b);
  // The timer that delays an acknowledgement fires after 10 to 20 ms.
  assert.ok(
    times[4] < 8,
    `acknowledged after ${times.map((time) => time.toFixed(1)).join(", ")} ms`,
  );
});

// Browsers drop the messages of a channel that ends before the page knows it.
test("a connection closed right after a channel opened stays up for a moment", async (t) => {
  const { offerer, answerer } = await connect(t);
  const announced = new Promise((resolve) => {
    answerer.ondatachannel = ({ channel }) => channel.label === "second" && resolve(channel);
  });
  const channel = offerer.createDataChannel("second");
  await once(channel, "open");
  channel.send("last");
  offerer.close();
  const remote = await announced;
  const started = performance.now();
  const messages = [];
  remote.onmessage = ({ data }) => messages.push(data);
  await once(remote, "close");
  const elapsed = performance.now() - started;
  assert.deepEqual(messages, ["last"]);
  // Without the wait, the close event comes after the usual 25 ms.
  assert.ok(elapsed > 45, `the connection ended after ${elapsed.toFixed()} ms`);
});
