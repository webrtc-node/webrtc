"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { setImmediate: nextTask, setTimeout: delay } = require("node:timers/promises");
const { Worker } = require("node:worker_threads");
const { RTCPeerConnection } = require("..");

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

function assertConnected(peer) {
  assert.match(peer.iceConnectionState, /^(connected|completed)$/);
  assert.ok(peer.sctp.transport.iceTransport.getSelectedCandidatePair());
  assert.equal(peer.connectionState, "connected");
}

for (const offer of [false, true]) {
  const source = offer ? "announced" : "created";
  test(`${source} channels open after ICE connects while signaling is busy`, async (t) => {
    const worker = new Worker(path.join(__dirname, "fixtures", "pending-operations-peer.js"), {
      workerData: { offer },
    });
    const peer = new RTCPeerConnection();
    t.after(async () => {
      peer.close();
      await worker.terminate();
    });
    let channel;
    const messages = [];
    const events = [];
    let firstMessage;
    const received = new Promise((resolve) => {
      firstMessage = resolve;
    });
    const watch = (value) => {
      channel = value;
      channel.onopen = () => {
        assertConnected(peer);
        events.push("open");
      };
      channel.onmessage = ({ data }) => {
        events.push("message");
        messages.push(data);
        firstMessage();
      };
    };
    if (offer) {
      peer.ondatachannel = (event) => {
        assertConnected(peer);
        watch(event.channel);
      };
      const [description] = await once(worker, "message");
      await peer.setRemoteDescription(description);
      worker.postMessage(await describe(peer));
    } else {
      watch(peer.createDataChannel("order"));
      worker.postMessage(await describe(peer));
      const [answer] = await once(worker, "message");
      peer.setRemoteDescription(answer);
    }

    // ICE states wait for pending operations. Connecting takes a few milliseconds.
    const busyUntil = Date.now() + 500;
    const signaling = (async () => {
      while (Date.now() < busyUntil) {
        await Promise.all([peer.createOffer(), peer.createOffer(), peer.createOffer()]);
      }
    })();
    while (Date.now() < busyUntil) {
      if (channel?.readyState === "open") assertConnected(peer);
      await nextTask();
    }
    await signaling;
    await Promise.race([
      received,
      delay(10000, null, { ref: false }).then(() => assert.fail("No message arrived")),
    ]);
    assertConnected(peer);
    assert.equal(channel.readyState, "open");
    assert.deepEqual(events, ["open", "message"]);
    assert.deepEqual(messages, ["first"]);
  });
}
