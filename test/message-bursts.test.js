"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const { createRelay, describe } = require("./fixtures/relay");

const isData = (data) => data[0] === 23; // DTLS application data
const message = new Uint8Array(64 * 1024); // takes 57 packets

async function connect(t, oneWayDelay) {
  const relay = await createRelay(t);
  relay.delay = oneWayDelay;
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  const init = { negotiated: true, id: 0 };
  const channel = caller.createDataChannel("", init);
  const remote = callee.createDataChannel("", init);
  const opened = [channel, remote].map((side) => once(side, "open"));
  await callee.setRemoteDescription(await describe(caller, relay.ports[1]));
  await caller.setRemoteDescription(await describe(callee, relay.ports[0]));
  await Promise.all(opened);
  // Returns how long the message takes to arrive.
  const send = async () => {
    const started = performance.now();
    channel.send(message);
    await once(remote, "message");
    return performance.now() - started;
  };
  // Returns how many packets the sender has sent.
  const countPackets = async () => {
    const stats = [...(await caller.getStats()).values()];
    return stats.find(({ type }) => type === "transport").packetsSent;
  };
  return { relay, send, countPackets };
}

test("a large message after a pause arrives without extra round trips", {
  timeout: 60_000,
}, async (t) => {
  // One way takes 100 ms. Waiting for a single acknowledgement makes it 300 ms. A busy machine can
  // delay any message, so the fastest of the last four counts. If it loses or holds back a packet,
  // the connection must send less at once for a while. Only then, another connection gets a chance.
  const attempts = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const { send, countPackets } = await connect(t, 100);
    const times = [];
    const packets = [];
    // The connection learns how many packets the path takes at once.
    for (let i = 0; i < 10; i++) {
      const before = await countPackets();
      times.push(Math.round(await send()));
      await delay(250);
      packets.push((await countPackets()) - before);
    }
    attempts.push(`arrived after ${times.join(", ")} ms with ${packets.join(", ")} packets`);
    if (Math.min(...times.slice(-4)) < 250) return;
    const sentAgain = packets.some((count) => count > Math.min(...packets));
    assert.ok(sentAgain, attempts.join("; "));
  }
  assert.fail(attempts.join("; "));
});

test("a path that drops large bursts gets smaller ones", { timeout: 30_000 }, async (t) => {
  const { relay, send } = await connect(t, 20);
  let lost = 0;
  let waiting = 0;
  // A queue for 24 packets that forwards one every millisecond.
  let updated = performance.now();
  relay.lose = (data, side) => {
    if (side !== 0 || !isData(data)) return false;
    const now = performance.now();
    waiting = Math.max(0, waiting - (now - updated));
    updated = now;
    if (waiting >= 24) {
      lost++;
      return true;
    }
    waiting++;
    return false;
  };
  const losses = [];
  for (let i = 0; i < 40; i++) {
    lost = 0;
    await send();
    losses.push(lost);
    await delay(60);
  }
  const affected = losses.slice(10).filter((count) => count > 0).length;
  assert.ok(affected <= 15, `packets lost for each message: ${losses.join(", ")}`);
});
