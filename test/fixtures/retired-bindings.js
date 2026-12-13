"use strict";

const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { connectRemotePeer, waitFor } = require("./remote-datachannel");

async function echo(channel, text) {
  const received = waitFor(channel, "message");
  channel.send(text);
  assert.equal((await received).data, text);
}

async function main() {
  const remote = await connectRemotePeer({ echo: true });
  try {
    const { channel: control, peerConnection: peer } = remote;
    await echo(control, "ready");
    // Verify the same Worker can deliver a full burst without a concurrent close.
    const delivered = [];
    control.onmessage = ({ data }) => delivered.push(data.byteLength);
    await remote.request("burst", { label: control.label });
    while (delivered.length < 4) await waitFor(control, "message");
    control.onmessage = null;
    assert.deepEqual(delivered, [32768, 32768, 32768, 32768]);

    const retired = new Set();
    const streams = new Set();
    const payloadRefs = [];
    const dispatch = peer._handleNativeMessages;
    peer._handleNativeMessages = function (ids, payloads) {
      for (const data of payloads) {
        if (data instanceof ArrayBuffer) payloadRefs.push(new WeakRef(data));
      }
      return dispatch.call(this, ids, payloads);
    };

    let closes = 0;
    for (let i = 0; i < 6; ++i) {
      const channel = peer.createDataChannel(`burst-${i}`);
      if (channel.readyState !== "open") await waitFor(channel, "open");
      await echo(channel, "ready");
      if (channel.bufferedAmount) await waitFor(channel, "bufferedamountlow");
      const binding = channel._native.bindingId;
      streams.add(channel.id);
      assert.ok(!retired.has(binding));
      channel.onmessage = () => {};
      channel.onclose = () => ++closes;
      const closed = waitFor(channel, "close");
      const signal = new Int32Array(new SharedArrayBuffer(4));
      // Queue real SCTP traffic before the scheduled native close. The Worker
      // can send while this thread is busy, without assuming which event wins.
      const sent = new Promise((resolve) => {
        setImmediate(() => {
          resolve(remote.request("burst", { label: channel.label, signal }));
          Atomics.wait(signal, 0, 0, 5000);
          Atomics.wait(signal, 0, 1, 12);
        });
      });
      channel.close();
      setImmediate(() => Atomics.wait(signal, 0, 1, 5));
      await Promise.all([closed, sent]);
      await remote.request("closed", { label: channel.label });
      retired.add(binding);
      await echo(control, `live-${i}`);
    }
    for (let i = 0; i < 10; ++i) {
      await delay(20);
      global.gc();
    }
    await echo(control, "still open");
    assert.equal(closes, retired.size);
    const retained = [...retired].filter((id) => peer._pendingNativeDataChannelEvents.has(id));
    const live = payloadRefs.filter((ref) => ref.deref()).length;
    console.log(
      JSON.stringify({
        streams: streams.size,
        payloads: payloadRefs.length,
        live,
        retired: retained.length,
      }),
    );
    assert.equal(retained.length, 0);
    assert.equal(live, 0);
  } finally {
    await remote.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
