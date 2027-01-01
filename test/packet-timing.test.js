"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

/** Connects two peers through a UDP relay that can stop packets and reports each one. */
async function connect(t) {
  const link = { cut: false, onpacket() {} };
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
      if (link.cut || closed || !remotes[to]) return;
      sockets[to].send(packet, remotes[to].port, remotes[to].address);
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
  link.cut = true;
  const channel = offerer.createDataChannel("second");
  assert.equal(channel.readyState, "connecting");
  await once(channel, "open", { signal: AbortSignal.timeout(5000) });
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
  // The timer that delays an acknowledgement never fires before 10 ms. A busy machine can delay
  // any of them, so the fastest one counts.
  assert.ok(
    times[0] < 8,
    `acknowledged after ${times.map((time) => time.toFixed(1)).join(", ")} ms`,
  );
});

// Browsers drop the messages of a channel that ends before the page knows it.
test("a connection closed right after a channel opened stays up for a moment", async (t) => {
  const { offerer, answerer } = await connect(t);
  const announced = new Promise((resolve) => {
    answerer.ondatachannel = ({ channel }) => channel.label === "second" && resolve(channel);
  });
  const started = performance.now();
  const channel = offerer.createDataChannel("second");
  await once(channel, "open");
  channel.send("last");
  offerer.close();
  const remote = await announced;
  const messages = [];
  remote.onmessage = ({ data }) => messages.push(data);
  await once(remote, "close");
  const elapsed = performance.now() - started;
  assert.deepEqual(messages, ["last"]);
  // The connection stays for 50 ms after the channel opened, and the close event comes 25 ms
  // later. Without that wait, everything takes less than 50 ms.
  assert.ok(elapsed > 60, `the connection ended after ${elapsed.toFixed()} ms`);
});

/** Opens a channel and waits until the remote peer has answered on it. */
async function openAnswered(offerer, answerer, label) {
  answerer.ondatachannel = ({ channel }) => {
    if (channel.label === label) channel.send("known");
  };
  const channel = offerer.createDataChannel(label);
  await once(channel, "message");
  return channel;
}

/** Closes the offerer and waits for the DTLS alert that ends the connection. */
function closeAndWaitForAlert(link, offerer) {
  return new Promise((resolve) => {
    link.onpacket = (from, packet) => {
      if (from === "offerer" && packet[0] === 21) resolve(performance.now());
    };
    offerer.close();
  });
}

test("a connection closes at once when the peer has answered on its new channel", {
  timeout: 20_000,
}, async (t) => {
  const times = [];
  // A busy machine can slow down single attempts, but none can beat the wait.
  for (let i = 0; i < 5; i++) {
    const { link, offerer, answerer } = await connect(t);
    await delay(60); // The first channel has no answer.
    const started = performance.now();
    await openAnswered(offerer, answerer, "second");
    times.push((await closeAndWaitForAlert(link, offerer)) - started);
  }
  assert.ok(
    Math.min(...times) < 49,
    `closed after ${times.map((time) => time.toFixed(1)).join(", ")} ms`,
  );
});

test("an answer on one channel does not shorten the wait for another", {
  timeout: 20_000,
}, async (t) => {
  const { link, offerer, answerer } = await connect(t);
  await delay(60);
  await openAnswered(offerer, answerer, "second");
  const started = performance.now();
  await once(offerer.createDataChannel("third"), "open");
  const elapsed = (await closeAndWaitForAlert(link, offerer)) - started;
  assert.ok(elapsed >= 49, `closed after ${elapsed.toFixed(1)} ms`);
});
