"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const { gathered, negotiated, opened } = require("./fixtures/peers");
const { udpPath } = require("./fixtures/udp-path");

const CHANGE_CIPHER_SPEC = 20;
const APPLICATION_DATA = 23;

async function connect(t, path) {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const channels = negotiated(peers);
  const [offerer, answerer] = peers;
  await offerer.setLocalDescription();
  await gathered(offerer);
  await answerer.setRemoteDescription(path.route(0, offerer.localDescription));
  await answerer.setLocalDescription();
  await gathered(answerer);
  await offerer.setRemoteDescription(path.route(1, answerer.localDescription));
  return channels;
}

test("packets that overtake the end of the handshake do not delay messages", {
  timeout: 20000,
}, async (t) => {
  const path = await udpPath(t);
  // The offerer is the DTLS server and ends the handshake. Loses that until SCTP has sent and
  // repeated its first packet.
  let early = 0;
  path.lose = (data, from) => {
    if (from !== 0) return false;
    if (data[0] === APPLICATION_DATA) early++;
    return data[0] === CHANGE_CIPHER_SPEC && early < 3;
  };
  const channels = await connect(t, path);
  await opened(channels);
  assert.ok(early >= 3);

  const [first, second] = channels;
  second.onmessage = ({ data }) => second.send(data);
  await delay(500);
  const start = performance.now();
  for (let index = 0; index < 20; index++) {
    const echoed = once(first, "message");
    first.send("message");
    await echoed;
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `20 round trips took ${Math.round(elapsed)} ms`);
});
