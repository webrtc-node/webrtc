"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { parseArgs } = require("node:util");
const vm = require("node:vm");
const { RTCPeerConnection } = require("..");
const { waitFor } = require("../test/fixtures/remote-datachannel");

const { values } = parseArgs({
  options: {
    scenario: { type: "string", default: "text" },
    rounds: { type: "string", default: "5" },
  },
});
const scenario = values.scenario;
const rounds = Number(values.rounds);
assert(
  ["text", "binary", "swap", "fair"].includes(scenario),
  "Expected text, binary, swap or fair",
);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100, "Expected 1–100 rounds");
const binary = scenario === "binary";
const size = binary ? 1024 : 128;
const count = { text: 128, binary: 128, swap: 32, fair: 1024 }[scenario];

async function localDescription(pc) {
  await pc.setLocalDescription();
  while (pc.iceGatheringState !== "complete") await waitFor(pc, "icegatheringstatechange");
  return pc.localDescription.toJSON();
}

async function ready(pc, channels) {
  await Promise.all(channels.map((dc) => dc.readyState === "open" || waitFor(dc, "open")));
  assert(pc._native.selectedCandidatePair() && !pc._pairedPeer);
  for (const dc of channels) {
    assert(dc._native.bindingId > 0 && dc._native.isOpen && !dc._pairedChannel);
  }
}

function sendBurst(channel, n) {
  for (let i = 0; i < n; i++) {
    if (binary) {
      const bytes = new Uint8Array(size);
      new DataView(bytes.buffer).setUint32(0, i);
      channel.send(bytes);
    } else {
      channel.send(String(i).padStart(size, "0"));
    }
  }
}

async function sender(pc, probe) {
  process.once("disconnect", () => pc.close());
  const incoming = binary ? waitFor(pc, "datachannel") : null;
  const negotiated = binary ? null : pc.createDataChannel("bulk", { negotiated: true, id: 2 });
  const [offer] = await once(process, "message", { signal: AbortSignal.timeout(15000) });
  await pc.setRemoteDescription(offer);
  process.send(await localDescription(pc));
  const bulk = negotiated ?? (await incoming).channel;
  probe.onmessage = ({ data }) => probe.send(data);
  bulk.onmessage = ({ data }) => sendBurst(bulk, Number(data));
  await ready(pc, [probe, bulk]);
  process.send(process.pid);
}

function attach(channel, kind, receive) {
  function plain(event) {
    receive(event);
  }
  function commented(event) {
    // [native code] is deliberately only a comment.
    receive(event);
  }
  let handler = plain;
  if (kind === "bound" || kind === "boundListener") handler = plain.bind(null);
  if (kind === "comment") handler = commented;
  if (kind === "foreign")
    handler = vm.runInNewContext("(receive) => (event) => receive(event)")(receive);
  if (kind === "listener" || kind === "boundListener") {
    channel.addEventListener("message", handler);
    return () => channel.removeEventListener("message", handler);
  }
  channel.onmessage = handler;
  return () => {
    channel.onmessage = null;
  };
}

function measure(bulk, probe, kind, messages, holdMs) {
  return new Promise((resolve, reject) => {
    const arrivals = [];
    let first, microtaskCount, immediateCount, immediateMs, echoCount, echoMs;
    let replacementCount = 0;
    const timeout = setTimeout(
      () => reject(new Error(`${kind}: received ${arrivals.length}/${messages}`)),
      30000,
    );
    function finish() {
      if (
        arrivals.length !== messages ||
        immediateCount === undefined ||
        echoCount === undefined ||
        microtaskCount === undefined
      )
        return;
      clearTimeout(timeout);
      detach();
      probe.onmessage = null;
      const elapsedMs = arrivals.at(-1);
      resolve({
        elapsedMs,
        messagesPerSecond: Math.round((messages * 1000) / elapsedMs),
        p50Ms: arrivals[Math.ceil(messages * 0.5) - 1],
        p99Ms: arrivals[Math.ceil(messages * 0.99) - 1],
        microtaskCount,
        immediateCount,
        immediateMs,
        echoCount,
        echoMs,
        replacementCount,
      });
    }
    probe.onmessage = ({ data }) => {
      assert.equal(data, "probe");
      echoMs = performance.now() - first;
      echoCount = arrivals.length;
      finish();
    };
    function receive({ data }) {
      const now = performance.now();
      assert.equal(binary ? data.byteLength : data.length, size);
      assert.equal(binary ? new DataView(data).getUint32(0) : Number(data), arrivals.length);
      arrivals.push(now - start);
      if (arrivals.length === 1) {
        first = now;
        queueMicrotask(() => {
          microtaskCount = arrivals.length;
          if (scenario === "swap") {
            bulk.onmessage = (event) => {
              replacementCount++;
              receive(event);
            };
          }
          finish();
        });
        setImmediate(() => {
          immediateCount = arrivals.length;
          immediateMs = performance.now() - first;
          finish();
        });
        probe.send("probe");
      }
      if (scenario === "fair") {
        // Controlled 25 µs handler work per message.
        while (performance.now() - now < 0.025) {}
      }
      if (arrivals.length === messages) finish();
    }
    const detach = attach(bulk, kind, receive);
    const start = performance.now();
    bulk.send(String(messages));
    // Let the independent sender build a backlog while the receiver is busy.
    if (holdMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  });
}

async function receiver(pc, probe) {
  const bulk = pc.createDataChannel("bulk", binary ? {} : { negotiated: true, id: 2 });
  bulk.binaryType = "arraybuffer";
  const child = fork(__filename, process.argv.slice(2), { execArgv: [], windowsHide: true });
  const exited = once(child, "exit");
  try {
    const signal = AbortSignal.timeout(20000);
    const answer = once(child, "message", { signal });
    child.send(await localDescription(pc));
    const [description] = await answer;
    const remoteReady = once(child, "message", { signal });
    await pc.setRemoteDescription(description);
    await ready(pc, [probe, bulk]);
    const [pid] = await remoteReady;
    assert.equal(pid, child.pid);
    assert.notEqual(pid, process.pid);
    const kinds =
      scenario === "fair"
        ? ["plain", "foreign", "listener"]
        : scenario === "swap"
          ? ["plain", "bound", "comment", "foreign"]
          : ["plain", "bound", "comment", "foreign", "listener", "boundListener"];
    for (const kind of kinds) await measure(bulk, probe, kind, 8, 0);
    const holds = scenario === "fair" ? [0, 60] : [scenario === "swap" ? 30 : 0];
    for (const holdMs of holds) {
      for (let round = 0; round < rounds; round++) {
        for (const kind of kinds) {
          const metrics = await measure(bulk, probe, kind, count, holdMs);
          console.log(
            JSON.stringify({
              node: process.version,
              platform: process.platform,
              arch: process.arch,
              scenario,
              round,
              kind,
              holdMs,
              count,
              size,
              ...metrics,
            }),
          );
        }
        kinds.push(kinds.shift());
      }
    }
  } finally {
    if (child.connected) child.disconnect();
    const kill = setTimeout(() => child.kill(), 5000);
    try {
      const [code, signal] = await exited;
      assert.equal(signal, null);
      assert.equal(code, 0);
    } finally {
      clearTimeout(kill);
      pc.close();
    }
  }
}

const pc = new RTCPeerConnection({ iceServers: [] });
const probe = pc.createDataChannel("probe", { negotiated: true, id: 4 });
const run = process.send ? sender : receiver;
run(pc, probe).catch((error) => {
  console.error(error);
  pc.close();
  if (process.connected) process.disconnect();
  process.exitCode = 1;
});
