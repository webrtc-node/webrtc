"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

const MiB = 1024 * 1024;

test("closed channels are collected before their native memory piles up", async (t) => {
  const child = fork(path.join(__dirname, "fixtures", "channel-names.js"), ["6000"], {
    windowsHide: true,
  });
  const peer = new RTCPeerConnection();
  t.after(() => {
    peer.close();
    child.kill("SIGKILL");
  });
  const before = process.memoryUsage.rss();
  let growth = 0;
  let seen = 0;
  peer.ondatachannel = () => {
    seen += 1;
    growth = Math.max(growth, process.memoryUsage.rss() - before);
  };
  peer.onicegatheringstatechange = () => {
    if (peer.iceGatheringState === "complete") child.send(peer.localDescription.toJSON());
  };
  // Takes up to 48 s on the macOS runners of GitHub.
  const signal = AbortSignal.timeout(150000);
  const [offer] = await once(child, "message", { signal });
  await peer.setRemoteDescription(offer);
  await peer.setLocalDescription();
  await once(child, "message", { signal });

  // The last events can still be waiting when the other process is done.
  const deadline = Date.now() + 5000;
  while (seen < 6001 && Date.now() < deadline) await delay(20);
  assert.equal(seen, 6001);
  assert.ok(growth < 750 * MiB, `Memory grew by ${Math.round(growth / MiB)} MiB`);
});
