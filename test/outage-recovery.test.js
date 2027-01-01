"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { gathered, negotiated, opened } = require("./fixtures/peers");
const { udpPath } = require("./fixtures/udp-path");

const MESSAGE = Buffer.alloc(1100);
const ONE_WAY_DELAY = 40;
const WARM_UP_PACKETS = 1500;
const OUTAGE = 600;
// The timeouts of an outage must not count as a slow path: sending starts with one packet and
// doubles each round trip. Growth by one packet per round trip gets to about 100 packets.
const WATCHED = 12 * 2 * ONE_WAY_DELAY;
const MIN_PACKETS = 250;

test("sending speeds up quickly after an outage", { timeout: 30000 }, async (t) => {
  const path = await udpPath(t);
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
  await opened(channels);

  path.delay = ONE_WAY_DELAY;
  let packets = 0;
  let outageEnd = 0;
  let recoveredAt = 0;
  let afterOutage = 0;
  const watched = new Promise((resolve) => {
    path.lose = (data, from) => {
      const now = performance.now();
      const isData = from === 0 && data.length >= MESSAGE.length;
      if (!outageEnd) {
        if (isData && ++packets === WARM_UP_PACKETS) outageEnd = now + OUTAGE;
        return false;
      }
      if (now < outageEnd) return true;
      if (isData) {
        recoveredAt ||= now;
        if (now - recoveredAt < WATCHED) afterOutage++;
        else resolve();
      }
      return false;
    };
  });
  const [sender] = channels;
  sender.bufferedAmountLowThreshold = 500_000;
  const fill = () => {
    while (sender.bufferedAmount < 1_000_000) sender.send(MESSAGE);
  };
  sender.onbufferedamountlow = fill;
  fill();
  await watched;
  assert.ok(afterOutage >= MIN_PACKETS, `${afterOutage} packets in ${WATCHED} ms`);
});
