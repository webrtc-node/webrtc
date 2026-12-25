"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { Worker } = require("node:worker_threads");

const MESSAGE_SIZE = 64 * 1024;
const MESSAGE_COUNT = 2400; // 150 MiB

// The remote peer runs in a worker, so a busy receiver does not slow it down.
function connect(t) {
  const { RTCPeerConnection } = require("..");
  const worker = new Worker(path.join(__dirname, "fixtures", "fast-sender.js"), {
    workerData: { size: MESSAGE_SIZE, count: MESSAGE_COUNT },
  });
  const peer = new RTCPeerConnection();
  const sent = { messages: 0 };
  t.after(async () => {
    peer.close();
    await worker.terminate();
  });
  let resolveControl;
  const control = new Promise((resolve) => {
    resolveControl = resolve;
  });
  const channel = new Promise((resolve, reject) => {
    worker.on("error", reject);
    peer.ondatachannel = (event) => {
      if (event.channel.label === "control") resolveControl(event.channel);
      else resolve(event.channel);
    };
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === "complete") worker.postMessage(peer.localDescription.toJSON());
    };
    worker.on("message", async (message) => {
      if (message.sent !== undefined) {
        sent.messages = message.sent;
      } else {
        await peer.setRemoteDescription(message);
        await peer.setLocalDescription();
      }
    });
  });
  return { peer, channel, control, sent };
}

function checkOrder(channel) {
  const state = { received: 0, inOrder: true };
  state.check = ({ data }) => {
    if (new DataView(data).getUint32(0, true) !== state.received++) state.inOrder = false;
  };
  channel.binaryType = "arraybuffer";
  return state;
}

async function waitForAll(state) {
  const deadline = Date.now() + 30000;
  while (state.received < MESSAGE_COUNT && Date.now() < deadline) await delay(20);
  assert.equal(state.received, MESSAGE_COUNT);
  assert.equal(state.inOrder, true);
}

test("a slow message handler holds back the sender without losing messages", async (t) => {
  const { channel: connected, sent } = connect(t);
  const channel = await connected;
  const state = checkOrder(channel);
  let slow = true;
  channel.onmessage = (event) => {
    state.check(event);
    const until = performance.now() + (slow ? 10 : 0);
    while (performance.now() < until);
  };
  await delay(1500);
  // 16 MiB may wait here, and a few more in the transport and in the sender's buffer.
  const ahead = (sent.messages - state.received) * MESSAGE_SIZE;
  assert.ok(state.received > 0);
  assert.ok(ahead < 32 * 1024 * 1024, `The sender is ${ahead} bytes ahead`);
  slow = false;
  await waitForAll(state);
});

test("messages for a channel without a listener are limited and kept", async (t) => {
  const { peer, channel: connected, sent } = connect(t);
  const announce = peer.ondatachannel;
  peer.ondatachannel = null;
  await delay(1500);
  assert.ok(sent.messages > 0);
  const ahead = sent.messages * MESSAGE_SIZE;
  assert.ok(ahead < 32 * 1024 * 1024, `The sender is ${ahead} bytes ahead`);

  peer.ondatachannel = announce;
  const channel = await connected;
  const state = checkOrder(channel);
  channel.onmessage = state.check;
  await waitForAll(state);
});

test("a blocked JavaScript thread holds back the sender without losing messages", async (t) => {
  const { channel: connected } = connect(t);
  const channel = await connected;
  const state = checkOrder(channel);
  channel.onmessage = state.check;
  while (state.received === 0) await delay(1);

  const before = process.memoryUsage.rss();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  const growth = process.memoryUsage.rss() - before;
  assert.ok(growth < 80 * 1024 * 1024, `Memory grew by ${growth} bytes`);
  await waitForAll(state);
});

test("closing a full channel lets the other channels of its peer continue", async (t) => {
  const { channel: connected, control } = connect(t);
  const channel = await connected;
  let received = 0;
  channel.onmessage = () => {
    // Fill the queue behind this message, then abandon it.
    if (received++ > 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    setImmediate(() => channel.close());
  };
  const other = await control;
  const [{ data }] = await once(other, "message", { signal: AbortSignal.timeout(20000) });
  assert.equal(data, "still open");
  assert.ok(received < MESSAGE_COUNT);
});

test("messages that arrive before a channel opens do not block other peers", async (t) => {
  const child = fork(path.join(__dirname, "fixtures", "negotiated-burst.js"), {
    windowsHide: true,
    env: { ...process.env, WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT: "2" },
  });
  t.after(() => child.kill("SIGKILL"));
  const [{ received }] = await once(child, "message", { signal: AbortSignal.timeout(40000) });
  assert.equal(received, 180000);
});

test("channels that wait for their event count towards the limit", async (t) => {
  const { RTCPeerConnection } = require("..");
  const count = 1000;
  const opened = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(path.join(__dirname, "fixtures", "channel-names.js"), {
    workerData: { size: 60000, count, opened },
  });
  const peer = new RTCPeerConnection();
  t.after(async () => {
    peer.close();
    await worker.terminate();
  });
  let seen = 0;
  const started = new Promise((resolve) => {
    peer.ondatachannel = () => {
      seen += 1;
      if (seen === 2) resolve();
    };
  });
  peer.onicegatheringstatechange = () => {
    if (peer.iceGatheringState === "complete") worker.postMessage(peer.localDescription.toJSON());
  };
  const done = new Promise((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", async (message) => {
      if (message.done) return resolve();
      await peer.setRemoteDescription(message);
      await peer.setLocalDescription();
    });
  });
  await started;
  const before = Atomics.load(opened, 0);
  const until = performance.now() + 1500;
  while (performance.now() < until);
  const ahead = Atomics.load(opened, 0) - before;
  assert.ok(ahead <= 200, `${ahead} channels opened while the event loop was busy`);

  await done;
  const deadline = Date.now() + 5000;
  while (seen < count + 1 && Date.now() < deadline) await delay(20);
  assert.equal(seen, count + 1);
});
