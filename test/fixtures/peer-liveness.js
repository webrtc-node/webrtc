"use strict";

const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("../..");

const refs = new Map();
const events = [];
const roots = [];
let late;
function observe(event) {
  events.push(event.type);
}

async function create(mode) {
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel(mode);
  refs.set(mode, new WeakRef(peer));
  switch (mode) {
    case "property":
      peer.onconnectionstatechange = observe;
      break;
    case "once":
      peer.addEventListener("connectionstatechange", observe, { once: true });
      break;
    case "channel":
      channel.onmessage = observe;
      break;
    case "listener":
      channel.addEventListener("open", observe);
      break;
    case "reference":
      roots.push(channel);
      break;
    case "transport":
      await peer.setLocalDescription(await peer.createOffer());
      peer.sctp.onstatechange = observe;
      break;
    case "empty":
      // Hold the worker at the handoff boundary with zero payload bytes.
      channel._native = {
        isOpen: true,
        hasPendingSends: true,
        bufferedAmount: 0,
        sendString: () => true,
      };
      channel._readyState = "open";
      channel.send("");
      break;
    case "operation":
      // Keep the resolver on the peer so the harness cannot root it.
      peer._chainOperation(
        () =>
          new Promise((resolve) => {
            peer.finish = resolve;
          }),
      );
      break;
    case "send": {
      channel._readyState = "open";
      channel._nativeReadyForSend = () => true;
      channel._sendNativeBinary = () => {
        events.push("send");
        return true;
      };
      const blob = new Blob(["x"]);
      blob.arrayBuffer = () =>
        new Promise((resolve) => {
          peer.finish = resolve;
        });
      channel.send(blob);
      break;
    }
    case "late":
      late = peer._nativeEvents.dispatch;
      break;
    default:
      throw new Error(mode);
  }
}

async function collect() {
  for (let i = 0; i < 20; ++i) {
    await delay(40);
    global.gc();
  }
}

function release() {
  const state = { target: "peerconnection", type: "connectionstatechange", state: "connecting" };
  for (const [mode, ref] of refs) {
    const peer = ref.deref();
    if (mode === "late") {
      assert.equal(peer, undefined);
      late(state);
      late([state]);
      late(Uint32Array.of(1), ["late"]);
      continue;
    }
    assert.ok(peer, mode);
    const [channel] = peer._channels.values();
    switch (mode) {
      case "property":
        peer._nativeEvents.dispatch(state);
        peer.onconnectionstatechange = null;
        break;
      case "once":
        peer._nativeEvents.dispatch([state]);
        break;
      case "channel":
        channel.dispatchEvent({ type: "message" });
        channel.onmessage = null;
        break;
      case "listener":
        channel.removeEventListener("open", observe);
        break;
      case "transport":
        peer.sctp.onstatechange = null;
        break;
      case "empty":
        channel._native.hasPendingSends = false;
        break;
      case "operation":
        peer.finish();
        break;
      case "send":
        peer.finish(new ArrayBuffer(1));
        break;
    }
  }
  roots.length = 0;
}

async function main() {
  for (const mode of [
    "property",
    "once",
    "channel",
    "listener",
    "reference",
    "transport",
    "empty",
    "operation",
    "send",
    "late",
  ]) {
    await create(mode);
  }
  await collect();
  release();
  await collect();
  assert.deepEqual(events, ["connectionstatechange", "connectionstatechange", "message", "send"]);
  for (const [mode, ref] of refs) assert.equal(ref.deref(), undefined, mode);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
