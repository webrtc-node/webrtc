"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const test = require("node:test");

test("process exit waits once for all peers whose remote side vanished", async (t) => {
  const child = fork(path.join(__dirname, "fixtures", "vanished-peers.js"), {
    windowsHide: true,
  });
  t.after(() => child.kill("SIGKILL"));
  const exit = once(child, "exit");
  const [{ connected }] = await once(child, "message", { signal: AbortSignal.timeout(20000) });
  assert.equal(connected, 4);

  // One native close waits up to 5 seconds. Four in a row need 20.
  const started = performance.now();
  const [code] = await Promise.race([
    exit,
    once(child, "never", { signal: AbortSignal.timeout(30000) }),
  ]);
  assert.equal(code, 0);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 12000, `Exit took ${Math.round(elapsed)} ms`);
});

test("closing peers that still receive messages leaves the transport threads usable", async (t) => {
  // Two transport threads are the minimum, so two blocked ones stop the process.
  const child = fork(path.join(__dirname, "fixtures", "close-under-load.js"), {
    windowsHide: true,
    env: { ...process.env, WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT: "2" },
  });
  t.after(() => child.kill("SIGKILL"));
  const rounds = [];
  child.on("message", ({ round }) => rounds.push(round));
  const [code] = await once(child, "exit", { signal: AbortSignal.timeout(50000) });
  assert.equal(code, 0);
  assert.deepEqual(rounds, [1, 2, 3, 4]);
});
