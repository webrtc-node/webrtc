"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { Worker } = require("node:worker_threads");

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
