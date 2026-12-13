"use strict";

const { createHook } = require("node:async_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("../..");

// Track only IDs. Keeping resource objects would affect the lifetime under test.
const dispatchers = new Set();
const hook = createHook({
  init(id, type) {
    if (type === "webrtc-node events") dispatchers.add(id);
  },
  destroy(id) {
    dispatchers.delete(id);
  },
});

async function sample(mode) {
  const peer = new RTCPeerConnection();
  if (mode === "idle") return { peer: new WeakRef(peer) };
  if (mode === "channel") peer.createDataChannel("idle");
  else await peer.createOffer();
  const refs = { peer: new WeakRef(peer), native: new WeakRef(peer._native) };
  if (mode === "closed") peer.close();
  return refs;
}

async function collect(groups) {
  // WeakRef targets are kept alive until the end of the current job.
  for (let cycle = 0; cycle < 20; ++cycle) {
    await delay(40);
    global.gc();
  }
  await new Promise(setImmediate);
  const counts = Object.fromEntries(
    Object.entries(groups).map(([mode, refs]) => [
      mode,
      {
        peers: refs.filter((ref) => ref.peer.deref()).length,
        wrappers: refs.filter((ref) => ref.native?.deref()).length,
      },
    ]),
  );
  return { ...counts, dispatchers: dispatchers.size };
}

async function main() {
  hook.enable();
  const groups = {};
  const roots = [];
  for (const mode of ["idle", "closed", "offer", "channel", "rooted"]) {
    groups[mode] = [];
    for (let i = 0; i < 3; ++i) {
      const refs = await sample(mode);
      groups[mode].push(refs);
      if (mode === "rooted") roots.push(refs.peer.deref());
    }
  }
  const before = await collect(groups);
  for (const refs of Object.values(groups).flat()) refs.peer.deref()?.close();
  roots.length = 0;
  const after = await collect(groups);
  hook.disable();
  console.log(JSON.stringify({ before, after }));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
