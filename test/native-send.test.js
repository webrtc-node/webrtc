"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const vm = require("node:vm");
const { RTCPeerConnection } = require("..");
const { sendBufferedBursts } = require("./fixtures/buffered-bursts");
const { runBurst, MARKER } = require("./fixtures/peer-close-burst");
const { connectRemotePeer } = require("./fixtures/remote-datachannel");
const { answerer, endpoint } = require("./fixtures/transport-parity");

for (const separate of [true, false]) {
  const location = separate ? "child process" : "same process";
  test(`closing during a burst stops inbound messages and drains an accepted Blob with ${location}`, async (t) => {
    const local = endpoint();
    t.after(() => local("stop"));
    const remote = answerer(t, separate);
    const pid = await remote("start", { negotiated: true });
    assert.equal(pid !== process.pid, separate);
    await local("start", { offerer: true, negotiated: true });
    await remote("remote", await local("description", { delayed: false }));
    await local("remote", await remote("description", { delayed: false }));
    await Promise.all([local("open"), remote("open")]);
    await remote("closeOnFirst");
    await local("burst");
    const [rx, tx] = await Promise.all([remote("closed"), local("closed")]);
    assert.deepEqual(rx.messages, [["0", "open"]]);
    assert.deepEqual(tx.messages, [[97, 99, 107]]);
    assert.equal(rx.events.filter((e) => e === "close").length, 1);
  });
  const cases = ["ordinary", "relay", "negotiated relay", "delayed", "close before"];
  for (const mode of cases) {
    test(`transport parity: ${mode} ICE with ${location}`, async (t) => {
      const local = endpoint();
      t.after(() => local("stop"));
      const remote = answerer(t, separate);
      const relay = mode.endsWith("relay");
      const negotiated = mode.startsWith("negotiated");
      const cancel = mode === "close before";
      const delayed = mode === "delayed" || cancel;
      const pid = await remote("start", { relay, negotiated });
      assert.equal(pid !== process.pid, separate);
      await local("start", { relay, negotiated, offerer: true });
      const offer = await local("description", { delayed });
      await remote("remote", offer);
      const answer = await remote("description", { delayed });
      await local("remote", answer);
      if (relay || delayed) {
        assert.ok(!/^a=candidate:/m.test(offer.sdp) && !/^a=candidate:/m.test(answer.sdp));
        // Observe several event-loop turns with no usable candidate pair.
        await delay(700);
        for (const handle of [local, remote]) {
          const status = await handle("snapshot");
          assert.equal(status.selected, false);
          assert.equal(status.nativeOpen, false);
          assert.deepEqual(status.events, []);
          assert.deepEqual(status.messages, []);
          const created = handle === local || negotiated;
          assert.equal(status.state, created ? "connecting" : null);
          if (created) assert.equal(await handle("probe"), "InvalidStateError");
        }
        if (relay) return;
        if (cancel) {
          await local("cancel");
          await Promise.all([local("control"), remote("control")]);
        }
        await remote("trickle", await local("candidates"));
        await local("trickle", await remote("candidates"));
        if (cancel) {
          const [sender, receiver] = await Promise.all([local("confirm"), remote("confirm")]);
          assert.deepEqual(sender.events, ["close"]);
          assert.equal(sender.state, "closed");
          assert.deepEqual(receiver.events, []);
          assert.equal(receiver.state, null);
          return;
        }
      }
      const [sender, receiver] = await Promise.all([local("open"), remote("open")]);
      assert.equal(sender.nativeOpen && receiver.nativeOpen, true);
      assert.ok([sender, receiver].every(({ ice }) => ["connected", "completed"].includes(ice)));
      assert.deepEqual(sender.events, ["open"]);
      assert.deepEqual(receiver.events, ["datachannel", "open"]);
      await local("send", "offerer");
      await remote("send", "answerer");
      const received = await remote("received");
      assert.deepEqual(received.messages, ["offerer", [0, 128, 255]]);
      assert.deepEqual(received.events, ["datachannel", "open"]);
      assert.deepEqual((await local("received")).messages, ["answerer", [0, 128, 255]]);
    });
  }
}

for (const separate of [false, true]) {
  for (const negotiated of [false, true]) {
    for (const applied of [false, true]) {
      test(`active native close after restart offer (applied=${applied}, negotiated=${negotiated}, separate=${separate})`, async (t) => {
        const local = endpoint();
        t.after(() => local("stop"));
        const remote = answerer(t, separate);
        const pid = await remote("start", { negotiated });
        assert.equal(pid !== process.pid, separate);
        await local("start", { offerer: true, negotiated });
        async function exchange() {
          await remote("remote", await local("description", {}));
          await local("remote", await remote("description", {}));
        }
        await exchange();
        await Promise.all([local("open"), remote("open")]);
        if (applied) {
          await local("restart");
          await exchange();
        } else {
          await local("propose");
        }
        await local("send", "last");
        assert.deepEqual((await remote("received")).messages, ["last", [0, 128, 255]]);
        // Trigger a real transport close without the public close() shortcut.
        await local("nativeClose");
        for (const handle of [local, remote]) {
          const status = await handle("closed");
          assert.deepEqual(status.events.slice(-2), ["closing", "close"]);
          assert.equal(status.events.filter((type) => type === "close").length, 1);
          assert.equal(status.nativeOpen, false);
          assert.equal(status.registered, false);
          assert.equal(await handle("probe"), "InvalidStateError");
        }
      });
    }
  }
}

for (const separate of [false, true]) {
  for (const negotiated of [false, true]) {
    for (const closePeer of [false, true]) {
      test(`copied offer cannot close an established channel (peer=${closePeer}, negotiated=${negotiated}, separate=${separate})`, async (t) => {
        const local = endpoint();
        t.after(() => local("stop"));
        const remote = answerer(t, separate);
        const pid = await remote("start", { negotiated });
        assert.equal(pid !== process.pid, separate);
        await local("start", { offerer: true, negotiated });
        const offer = await local("description", {});
        await remote("remote", offer);
        await local("remote", await remote("description", {}));
        const [active] = await Promise.all([local("open"), remote("open")]);

        const copy = new RTCPeerConnection();
        t.after(() => copy.close());
        const unrelated = closePeer
          ? null
          : copy.createDataChannel("unrelated", { negotiated: true, id: active.id });
        await copy.setRemoteDescription(structuredClone(offer));
        if (unrelated) {
          assert.equal(unrelated.readyState, "connecting");
          const closed = nextEvent(unrelated, "close");
          unrelated.close();
          await closed;
        } else {
          copy.close();
        }
        // Cross the queued close tasks, then prove both endpoints still work.
        await delay(50);
        const status = await local("snapshot");
        assert.equal(status.nativeOpen, true);
        assert.equal(status.state, "open");
        assert.equal(status.connection, "connected");
        assert.deepEqual(status.events, ["open"]);
        await local("send", "still open");
        await remote("send", "reply");
        assert.deepEqual((await remote("received")).messages, ["still open", [0, 128, 255]]);
        assert.deepEqual((await local("received")).messages, ["reply", [0, 128, 255]]);
      });
    }
  }
}

for (const separate of [false, true]) {
  for (const negotiated of [false, true]) {
    for (const trickle of [false, true]) {
      test(`restart rollback preserves the active transport (trickle=${trickle}, negotiated=${negotiated}, separate=${separate})`, async (t) => {
        const local = endpoint();
        t.after(() => local("stop"));
        const remote = answerer(t, separate);
        const pid = await remote("start", { negotiated });
        assert.equal(pid !== process.pid, separate);
        await local("start", { offerer: true, negotiated });
        await remote("remote", await local("description", { delayed: trickle }));
        await local("remote", await remote("description", { delayed: trickle }));
        if (trickle) {
          await remote("trickle", await local("candidates"));
          await local("trickle", await remote("candidates"));
        }
        await Promise.all([local("open"), remote("open")]);
        const details = () => Promise.all([local("transport"), remote("transport")]);
        const before = await details();
        await local("restart");
        await local("description", {});
        await local("rollback");
        const after = await details();
        await local("send", "active");
        await remote("send", "response");
        assert.deepEqual((await remote("received")).messages, ["active", [0, 128, 255]]);
        assert.deepEqual((await local("received")).messages, ["response", [0, 128, 255]]);
        for (const transport of before) {
          assert.ok(transport.candidates.length > 0);
          assert.ok(transport.remote.length > 0);
          assert.ok(transport.pair);
          if (!separate) assert.equal(transport.certificates.length, 1);
        }
        assert.deepEqual(after, before);
      });
    }
  }
}

test("retired bindings release late Worker payloads while a sibling channel stays open", () => {
  const child = spawnSync(
    process.execPath,
    ["--expose-gc", path.join(__dirname, "fixtures", "retired-bindings.js")],
    {
      encoding: "utf8",
      timeout: 45000,
      windowsHide: true,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
});

test("worker setup failures report both peers without exposing SDP", async (t) => {
  const { RTCPeerConnection } = require("..");
  const failure = new Error("forced answer failure");
  t.mock.method(RTCPeerConnection.prototype, "setRemoteDescription", async () => {
    throw failure;
  });
  await assert.rejects(connectRemotePeer(), (error) => {
    assert.equal(error.cause, failure);
    assert.match(error.message, /local candidates=\d+, remote candidates=\d+/);
    assert.match(error.message, /worker: connection=\w+, ice=\w+, gathering=complete/);
    assert.doesNotMatch(error.message, /a=(candidate|ice-ufrag|ice-pwd):/);
    return true;
  });
});

test("native worker pool limits are validated at process startup", () => {
  const root = path.resolve(__dirname, "..");
  const start = `
    const { RTCPeerConnection } = require(${JSON.stringify(root)});
    const peer = new RTCPeerConnection();
    peer.createDataChannel("pool-limit");
    peer.close();
  `;
  const reject = `
    const assert = require("node:assert/strict");
    assert.throws(() => require(${JSON.stringify(root)}), {
      name: "RangeError",
      message: /WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT/,
    });
  `;
  const env = { ...process.env };
  for (const [limit, script] of [
    [undefined, start],
    ["2", start],
    ["1", reject],
    ["2.5", reject],
    ["4294967296", reject],
  ]) {
    if (limit === undefined) delete env.WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT;
    else env.WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT = limit;
    const child = spawnSync(process.execPath, ["-e", script], {
      env,
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
  }
});

test("binary sends accept cross-realm buffers and use intrinsic view boundaries", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const values = vm.runInNewContext(`[
    Uint8Array.of(1, 2, 3).buffer,
    new Uint8Array(Uint8Array.of(0, 4, 5, 0).buffer, 1, 2),
    new DataView(Uint8Array.of(0, 6, 7, 0).buffer, 1, 2),
    new Uint16Array([0x0808, 0x0909])
  ]`);
  for (const value of [
    Uint8Array.of(10, 11),
    new DataView(Uint8Array.of(12, 13).buffer),
    Uint8Array.of(14, 15).buffer,
  ]) {
    for (const key of ["buffer", "byteOffset", "byteLength"]) {
      Object.defineProperty(value, key, {
        get() {
          throw new Error(`unexpected ${key} getter`);
        },
      });
    }
    values.push(value);
  }
  for (const value of values) remote.channel.send(value);
  remote.channel.send(Buffer.from([0, 16, 17, 0]).subarray(1, 3));
  const received = await remote.request("received", { count: values.length + 1 });
  assert.deepEqual(received.messages, [
    [1, 2, 3],
    [4, 5],
    [6, 7],
    [8, 8, 9, 9],
    [10, 11],
    [12, 13],
    [14, 15],
    [16, 17],
  ]);
});

test("a send that meets a remote close is dropped instead of throwing", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const { channel } = remote;
  const native = channel._native;
  // The channel closes between the check that it is ready and the send.
  let isClosed = false;
  const refuse = () => {
    isClosed = true;
    throw new Error("DataChannel is not open");
  };
  channel._native = {
    bindingId: native.bindingId,
    bufferedAmount: 0,
    get isClosed() {
      return isClosed;
    },
    get isOpen() {
      return !isClosed;
    },
    close: () => native.close(),
    sendBinary: refuse,
    sendString: refuse,
  };
  assert.equal(channel.readyState, "open");
  channel.send("text");
  isClosed = false;
  channel.send(new Uint8Array(3));
  assert.equal(channel.bufferedAmount, 7);
});

test("detached buffers and views send empty binary messages", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const buffer = new ArrayBuffer(8);
  const values = [buffer, new Uint8Array(buffer, 2, 4), new DataView(buffer, 2, 4)];
  structuredClone(buffer, { transfer: [buffer] });
  const foreign = vm.runInNewContext("new ArrayBuffer(4)");
  structuredClone(foreign, { transfer: [foreign] });
  values.push(foreign, new ArrayBuffer(0), new Uint8Array(0), new DataView(new ArrayBuffer(0)));
  for (const value of values) remote.channel.send(value);
  assert.equal(remote.channel.bufferedAmount, 0);
  remote.channel.send("after empty messages");
  const received = await remote.request("received", { count: values.length + 1 });
  assert.deepEqual(received.messages, [...values.map(() => []), "after empty messages"]);
});

test("shared and resizable send buffers are rejected without enqueueing data", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const shared = new SharedArrayBuffer(8);
  const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
  const values = [
    shared,
    new Uint8Array(shared),
    new DataView(shared),
    resizable,
    new Uint8Array(resizable),
    new DataView(resizable),
    vm.runInNewContext("new ArrayBuffer(4, { maxByteLength: 8 })"),
  ];
  if (typeof SharedArrayBuffer.prototype.grow === "function") {
    const growable = new SharedArrayBuffer(8, { maxByteLength: 16 });
    values.push(new Uint8Array(growable), new DataView(growable));
  }
  for (const value of values) {
    assert.throws(() => remote.channel.send(value), TypeError);
    assert.equal(remote.channel.bufferedAmount, 0);
    assert.equal(remote.channel._native.bufferedAmount, 0);
  }
  remote.channel.send("after rejected buffers");
  assert.deepEqual((await remote.request("received", { count: 1 })).messages, [
    "after rejected buffers",
  ]);
});

test("queued sends copy buffer slices and preserve mixed-message order through close", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const { channel } = remote;
  const expected = [];
  let expectedBytes = 0;
  for (let index = 0; index < 256; index++) {
    const buffer = new ArrayBuffer(12);
    const view = new Uint8Array(buffer, 4, 4);
    view.set([index, 1, 2, 3]);
    expected.push(Array.from(view));
    expectedBytes += view.byteLength;
    channel.send(view);
    view.fill(0xff);
    structuredClone(buffer, { transfer: [buffer] });
  }
  for (const [text, received] of [
    ["世界", "世界"],
    ["a\0b", "a\0b"],
    ["😀", "😀"],
    ["\ud800", "\ufffd"],
  ]) {
    channel.send(text);
    expected.push(received);
    expectedBytes += Buffer.byteLength(text);
  }
  channel.send(new Blob([Uint8Array.of(4, 5, 6)]));
  expected.push([4, 5, 6]);
  expectedBytes += 3;
  channel.send("");
  expected.push("");
  channel.send(new Uint8Array());
  expected.push([]);
  channel.send("tail");
  expected.push("tail");
  expectedBytes += 4;
  assert.equal(channel.bufferedAmount, expectedBytes);
  channel.close();
  const received = await remote.request("received", { count: expected.length });
  assert.deepEqual(received.messages, expected);
  assert.equal(received.bytes, expectedBytes);
});

test("native close waits behind queued sends, including empty messages", async (t) => {
  const remote = await connectRemotePeer({ verifySequence: true });
  t.after(() => remote.close());
  const { channel } = remote;
  const payload = Buffer.alloc(4096, 0x5a);
  const messages = 1000;
  const capacity = 64 * 1024 * 1024;
  assert.equal(channel._native.availableSendBytes, capacity);
  for (let index = 0; index < messages; index++) {
    payload.writeUInt32LE(index, 0);
    assert.equal(channel._native.sendBinary(payload), true);
    const occupied = capacity - channel._native.availableSendBytes;
    // The worker may already have drained part or all of the batch.
    assert.ok(occupied >= 0 && occupied <= (index + 1) * (payload.length + 64));
    assert.equal(occupied % (payload.length + 64), 0);
  }
  channel._native.sendString("");
  channel._native.sendString("last");
  channel._native.close();
  channel._native.close();
  const received = await remote.request("received", { count: messages + 2 });
  assert.equal(received.count, messages + 2);
  assert.equal(received.bytes, messages * payload.byteLength + 4);
  const deadline = Date.now() + 5000;
  while (
    (channel._native.bufferedAmount > 0 || channel._native.availableSendBytes !== capacity) &&
    Date.now() < deadline
  ) {
    await delay(5);
  }
  assert.equal(channel._native.bufferedAmount, 0);
  assert.equal(channel._native.availableSendBytes, capacity);
});

test("deferred sends share the per-channel native backlog limit, including empty messages", async (t) => {
  const remote = await connectRemotePeer();
  t.after(() => remote.close());
  const { channel, peerConnection } = remote;
  const blob = new Blob([new Uint8Array(65536)]);
  // 1023 * (65536 + 64) leaves exactly one empty message in a 64 MiB queue.
  for (let i = 0; i < 1023; ++i) channel.send(blob);
  const bytes = 1023 * blob.size;
  assert.equal(channel.bufferedAmount, bytes);
  assert.equal(channel._native.bufferedAmount, 0);
  for (const data of [blob, "a", Uint8Array.of(1)]) {
    assert.throws(() => channel.send(data), { name: "OperationError" });
    assert.equal(channel.bufferedAmount, bytes);
  }
  channel.send("");
  assert.throws(() => channel.send(new Blob()), { name: "OperationError" });
  assert.equal(channel.bufferedAmount, bytes);
  peerConnection.close();
  await channel._sendTail;
  assert.equal(channel._deferredSendCost, 0);
  assert.equal(channel.bufferedAmount, bytes);
});

test("a send exceeding native queue capacity fails without changing bufferedAmount", async (t) => {
  const remote = await connectRemotePeer({ maxMessageSize: 70 * 1024 * 1024 });
  t.after(() => remote.close());
  const { channel } = remote;
  const payload = new Uint8Array(64 * 1024 * 1024 + 1);
  assert.throws(() => channel.send(payload), {
    name: "OperationError",
    message: "Native send queue is full",
  });
  assert.throws(() => channel.send("é".repeat(32 * 1024 * 1024 + 1)), {
    name: "OperationError",
    message: "Native send queue is full",
  });
  assert.equal(channel.bufferedAmount, 0);
  assert.equal(channel._native.bufferedAmount, 0);
  channel.send("after rejection");
  assert.equal((await remote.request("received", { count: 1 })).count, 1);
});

test("peer close is immediate after a reliable burst across processes", async () => {
  const result = await runBurst(path.resolve(__dirname, ".."));
  assert.deepEqual(result.immediateState, {
    peer: "closed",
    signaling: "closed",
    channel: "closed",
  });
  assert.deepEqual(result.rejections, []);
  assert.equal(result.accepted, MARKER + 1);
  assert.equal(result.remoteClosed, true);
  // The native queue test controls handoff ordering. A live transport may lose
  // the tail when peer close wins the race with delivery.
  assert.ok(result.packets.length <= MARKER + 1);
  assert.deepEqual(
    result.packets,
    Array.from({ length: result.packets.length }, (_, index) => index),
  );
});

test("closing a peer with queued sends preserves other peers sharing its send worker", async (t) => {
  const closing = await connectRemotePeer();
  t.after(() => closing.close());
  const survivor = await connectRemotePeer({ record: true });
  t.after(() => survivor.close());
  const payload = new Uint8Array(262144);
  for (let index = 0; index < 64; index++) closing.channel.send(payload);
  closing.peerConnection.close();
  survivor.channel.send("still connected");
  const received = await survivor.request("received", { count: 1 });
  assert.deepEqual(received.messages, ["still connected"]);
});

test("terminating a Worker with a native send backlog preserves other environments", () => {
  const root = path.resolve(__dirname, "..");
  const fixture = path.join(__dirname, "fixtures", "remote-datachannel.js");
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { connectRemotePeer } = require(workerData.fixture);
    (async () => {
      const remote = await connectRemotePeer();
      const payload = Buffer.alloc(262144);
      for (let index = 0; index < 100; index++) remote.channel.send(payload);
      if (workerData.closeFirst) remote.peerConnection.close();
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    })();
  `;
  const script = `
    const assert = require('node:assert/strict');
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    const { RTCPeerConnection } = require(${JSON.stringify(root)});
    (async () => {
      const pc = new RTCPeerConnection();
      pc.createDataChannel('survivor');
      for (const closeFirst of [false, true, false, true, false, true]) {
        const worker = new Worker(${JSON.stringify(workerScript)}, {
          eval: true, workerData: { fixture: ${JSON.stringify(fixture)}, closeFirst }
        });
        await once(worker, 'message');
        assert.equal(await worker.terminate(), 1);
        assert.equal((await pc.createOffer()).type, 'offer');
      }
      pc.close();
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.signal, null);
  assert.equal(child.stderr, "");
});

test("terminating receivers during native message bursts preserves the shared addon", async (t) => {
  const { RTCPeerConnection } = require("..");
  const survivor = new RTCPeerConnection();
  t.after(() => survivor.close());
  for (let cycle = 0; cycle < 12; cycle++) {
    const remote = await connectRemotePeer();
    try {
      remote.channel.send("ready");
      await remote.request("received", { count: 1 });
      for (let index = 0; index < 1000; index++) remote.channel.send(`message ${index}`);
    } finally {
      await remote.close();
    }
    assert.equal((await survivor.createOffer()).type, "offer");
  }
});

test("terminating the last addon environment permits a fresh environment to initialize", () => {
  const root = path.resolve(__dirname, "..");
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { RTCPeerConnection } = require(workerData);
    (async () => {
      const peers = [];
      for (let index = 0; index < 8; index++) {
        const pc = new RTCPeerConnection();
        pc.createDataChannel('last-environment-' + index);
        peers.push(pc);
        await pc.createOffer();
      }
      for (const pc of peers) pc.close();
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const script = `
    const assert = require('node:assert/strict');
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    (async () => {
      // Keep the parent free of the addon until every Worker environment has exited.
      for (let index = 0; index < 10; index++) {
        const worker = new Worker(${JSON.stringify(workerScript)}, {
          eval: true, workerData: ${JSON.stringify(root)}
        });
        const [message] = await once(worker, 'message');
        assert.equal(message, 'ready');
        assert.equal(await worker.terminate(), 1);
      }
      const { RTCPeerConnection } = require(${JSON.stringify(root)});
      const pc = new RTCPeerConnection();
      assert.equal((await pc.createOffer()).type, 'offer');
      pc.close();
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.signal, null);
  assert.equal(child.stderr, "");
});

function nextEvent(target, type) {
  return new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));
}

test("Worker native drain tracks repeated bursts", async (t) => {
  const remote = await connectRemotePeer({ verifySequence: true });
  t.after(() => remote.close());
  const { count, bytes } = await sendBufferedBursts(remote.channel);
  const received = await remote.request("received", { count });
  assert.equal(received.count, count);
  assert.equal(received.bytes, bytes);
});

test("bufferedamountlow follows native drain instead of the fallback polling interval", {
  timeout: 30_000,
}, async (t) => {
  const remote = await connectRemotePeer();
  t.after(() => remote.close());
  const { channel } = remote;
  // Without the fallback poll, only the native drain notice can release the bytes.
  // Elapsed time can't tell the two apart when the machine is busy.
  const schedule = channel._scheduleBufferedAmountDecrease;
  channel._scheduleBufferedAmountDecrease = function (waitForNativeDrain) {
    if (!waitForNativeDrain) schedule.call(this);
  };
  const payload = new Uint8Array(16384);
  const count = 25;
  for (let index = 0; index < count; index++) {
    const low = nextEvent(channel, "bufferedamountlow");
    channel.send(payload);
    assert.equal(channel.bufferedAmount, payload.byteLength);
    await low;
    assert.equal(channel.bufferedAmount, 0);
  }
  await remote.request("received", { count });
});

test("remote peer closure reports failed instead of the local-only closed state", async (t) => {
  const remote = await connectRemotePeer();
  t.after(() => remote.close());
  const { peerConnection, channel } = remote;
  const states = [];
  peerConnection.addEventListener("connectionstatechange", () => {
    states.push(peerConnection.connectionState);
  });
  const closed = nextEvent(channel, "close");
  await remote.request("close");
  await closed;
  for (let attempt = 0; attempt < 500 && peerConnection.connectionState !== "failed"; attempt++) {
    await delay(10);
  }
  assert.equal(peerConnection.connectionState, "failed");
  assert.equal(peerConnection.iceConnectionState, "disconnected");
  assert.equal(peerConnection.signalingState, "stable");
  assert.equal(peerConnection.sctp.transport.state, "closed");
  assert.ok(!states.includes("closed"), `states: ${states.join(", ")}`);
  assert.equal(new Set(states).size, states.length, `states: ${states.join(", ")}`);
  assert.doesNotThrow(() => peerConnection.createDataChannel("after-remote-close"));
});

test("bursts of small sends are bounded by bytes, not by a per-message job limit", async (t) => {
  const remote = await connectRemotePeer();
  t.after(() => remote.close());
  const { channel } = remote;
  const payload = new Uint8Array(1);
  const messages = 70000;
  for (let index = 0; index < messages; index++) channel.send(payload);
  assert.equal(channel.bufferedAmount, messages);
  // Delivering 70,000 messages takes several seconds on the slowest CI runners.
  const received = await remote.request("received", { count: messages }, 45000);
  assert.equal(received.count, messages);
  assert.equal(received.bytes, messages);
});

test("received binary payloads stay intact on both sides of the copy threshold", async (t) => {
  const remote = await connectRemotePeer({ record: true });
  t.after(() => remote.close());
  const { channel } = remote;
  const sizes = [16 * 1024 - 1, 16 * 1024, 16 * 1024 + 1, 1];
  const expected = [];
  for (const size of sizes) {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 31 + size) & 0xff;
    channel.send(bytes);
    channel.send(`after ${size}`);
    expected.push(Array.from(bytes), `after ${size}`);
  }
  const received = await remote.request("received", { count: expected.length });
  assert.deepEqual(received.messages, expected);
});
