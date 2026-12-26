"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { gathered, negotiated, opened } = require("./fixtures/peers");
const { udpPath } = require("./fixtures/udp-path");

const MESSAGE = Buffer.alloc(1100);
const MESSAGE_COUNT = 4000;
const FIRST_LOSS = 1000;
const LOSS_WINDOW = 200;
const MIN_LOST = 40;

test("a lost packet is sent again about once", { timeout: 60000 }, async (t) => {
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

  // Every second packet of one flight is lost. The acknowledgement then moves in many small steps
  // while the repeated packets are still on their way.
  path.delay = 25;
  let packets = 0;
  let lost = 0;
  let lossEnd = Number.POSITIVE_INFINITY;
  path.lose = (data, from) => {
    if (from !== 0 || data.length < MESSAGE.length) return false;
    packets++;
    if (packets === FIRST_LOSS) lossEnd = performance.now() + 2 * path.delay;
    if (packets < FIRST_LOSS || packets >= FIRST_LOSS + LOSS_WINDOW || packets % 2) return false;
    // A slow machine sends only a few packets in that time.
    if (lost >= MIN_LOST && performance.now() > lossEnd) return false;
    lost++;
    return true;
  };
  const [sender, receiver] = channels;
  let received = 0;
  const finished = new Promise((resolve) => {
    receiver.onmessage = () => {
      if (++received === MESSAGE_COUNT) resolve();
    };
  });
  sender.bufferedAmountLowThreshold = 200_000;
  for (let sent = 0; sent < MESSAGE_COUNT; sent++) {
    if (sender.bufferedAmount > 1_000_000) await once(sender, "bufferedamountlow");
    sender.send(MESSAGE);
  }
  await finished;
  assert.ok(lost >= MIN_LOST);
  const repeated = packets - MESSAGE_COUNT;
  assert.ok(repeated < lost * 1.5, `${lost} lost packets caused ${repeated} retransmissions`);
});
