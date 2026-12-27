const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");
const { sendBufferedBursts } = require("./fixtures/buffered-bursts");
const {
  RTCPeerConnection,
  RTCDtlsTransport,
  RTCIceTransport,
  RTCSctpTransport,
  RTCCertificate,
  RTCDataChannel,
  RTCDataChannelEvent,
  RTCIceCandidate,
  RTCIceCandidatePair,
  RTCSessionDescription,
  RTCPeerConnectionIceErrorEvent,
} = require("..");
const { SimpleEventTarget: EventTarget } = require("../dist/events");

function waitFor(target, type, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(type, onEvent);
      reject(new Error(`Timed out waiting for ${type}`));
    }, timeout);
    function onEvent(event) {
      clearTimeout(timer);
      target.removeEventListener(type, onEvent);
      resolve(event);
    }
    target.addEventListener(type, onEvent);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForOpen(channel) {
  return channel.readyState === "open" ? Promise.resolve() : waitFor(channel, "open");
}

async function waitForState(target, state) {
  while (target.state !== state) await waitFor(target, "statechange");
}

async function waitForSctpConnected(...peerConnections) {
  await Promise.all(
    peerConnections.map(async (peerConnection) => {
      while (peerConnection.sctp?.state !== "connected") {
        await waitFor(peerConnection.sctp, "statechange");
      }
    }),
  );
}

async function waitForSelectedCandidatePair(iceTransport) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const pair = iceTransport.getSelectedCandidatePair();
    if (pair) return pair;
    await delay(10);
  }
  throw new Error("Timed out waiting for selected candidate pair");
}

function candidateTransportEndpoint(candidate) {
  return {
    component: candidate.component,
    protocol: candidate.protocol,
    port: candidate.port,
  };
}

function descriptionIceUfrag(description) {
  return /(?:^|\r?\n)a=ice-ufrag:([^\r\n]+)/m.exec(description?.sdp || "")?.[1] ?? null;
}

function descriptionWithMaxMessageSize(description, value) {
  return {
    type: description.type,
    sdp: description.sdp.replace(/^a=max-message-size:\d+\r\n/m, `a=max-message-size:${value}\r\n`),
  };
}

function fakeNativeDataChannel() {
  return {
    bindingId: 98765,
    id: 0,
    label: "late",
    ordered: true,
    maxPacketLifeTime: null,
    maxRetransmits: null,
    protocol: "",
    negotiated: false,
    bufferedAmount: 0,
    isOpen: true,
    isClosed: false,
    maxMessageSize: 262144,
    close() {
      this.isOpen = false;
      this.isClosed = true;
    },
    setBufferedAmountLowThreshold() {},
    sendString() {
      return true;
    },
    sendBinary() {
      return true;
    },
  };
}

function collectMessages(channel, count, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const timer = setTimeout(() => {
      channel.removeEventListener("message", onMessage);
      reject(new Error(`Timed out waiting for ${count} messages`));
    }, timeout);
    function onMessage(event) {
      messages.push(event.data);
      if (messages.length === count) {
        clearTimeout(timer);
        channel.removeEventListener("message", onMessage);
        resolve(messages);
      }
    }
    channel.addEventListener("message", onMessage);
  });
}

async function addIceCandidateBestEffort(peerConnection, candidate) {
  try {
    await peerConnection.addIceCandidate(candidate);
  } catch {
    // ICE restart can leave older gathered candidates in flight. Unit helpers
    // mirror browser-style candidate exchange and keep those races non-fatal.
  }
}

function exchangeIceCandidates(offerer, answerer) {
  offerer.addEventListener("icecandidate", (event) => {
    if (event.candidate && answerer.signalingState !== "closed") {
      addIceCandidateBestEffort(answerer, event.candidate);
    }
  });

  answerer.addEventListener("icecandidate", (event) => {
    if (event.candidate && offerer.signalingState !== "closed") {
      addIceCandidateBestEffort(offerer, event.candidate);
    }
  });
}

async function exchangeSessionDescriptions(offerer, answerer) {
  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await answerer.setRemoteDescription(offerer.localDescription);

  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answerer.localDescription);
}

async function exchangeOfferAnswer(offerer, answerer) {
  const offererCandidates = [];
  const answererCandidates = [];

  offerer.onicecandidate = (event) => {
    if (!event.candidate) return;
    if (answerer.remoteDescription) {
      addIceCandidateBestEffort(answerer, event.candidate);
    } else {
      offererCandidates.push(event.candidate);
    }
  };

  answerer.onicecandidate = (event) => {
    if (!event.candidate) return;
    if (offerer.remoteDescription) {
      addIceCandidateBestEffort(offerer, event.candidate);
    } else {
      answererCandidates.push(event.candidate);
    }
  };

  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await answerer.setRemoteDescription(offerer.localDescription);
  for (const candidate of offererCandidates.splice(0)) {
    await addIceCandidateBestEffort(answerer, candidate);
  }

  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answerer.localDescription);
  for (const candidate of answererCandidates.splice(0)) {
    await addIceCandidateBestEffort(offerer, candidate);
  }
}

function closeAll(...peers) {
  for (const peer of peers) {
    try {
      peer?.close();
    } catch {
      // Tests should not leak native peers when an earlier assertion fails.
    }
  }
}

async function closeAllAndWait(...peers) {
  closeAll(...peers);
  await delay(1500);
}

function runNodeScript(script, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Child process did not exit within ${timeout}ms\n${output}`));
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });
}

test("the fields of an RTCIceCandidate are read-only", () => {
  const line = "candidate:1 1 udp 2130706431 192.0.2.1 5000 typ host";
  const candidate = new RTCIceCandidate({ candidate: line, sdpMid: "0" });
  const before = { ...candidate };
  assert.equal(before.address, "192.0.2.1");
  for (const name of Object.keys(before)) {
    assert.equal(Reflect.set(candidate, name, "changed"), false);
  }
  assert.deepEqual({ ...candidate }, before);
  // Applications change a candidate by creating another one.
  const changed = new RTCIceCandidate({ ...candidate.toJSON(), sdpMid: "1" });
  assert.equal(changed.sdpMid, "1");
});

test("RTCSessionDescription and RTCIceCandidate expose WebRTC-shaped JSON", () => {
  const description = new RTCSessionDescription({ type: "offer", sdp: "v=0\r\n" });
  assert.deepEqual(description.toJSON(), { type: "offer", sdp: "v=0\r\n" });

  const candidate = new RTCIceCandidate({
    candidate: "candidate:1 1 UDP 1 127.0.0.1 9 typ host",
    sdpMid: "0",
  });
  assert.equal(candidate.candidate.includes("candidate:1"), true);
  assert.equal(candidate.sdpMid, "0");
});

test("setRemoteDescription resolves after native-backed offer signalingstatechange", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("timing");

  const states = [];
  answerer.addEventListener("signalingstatechange", () => states.push(answerer.signalingState));

  const offer = await offerer.createOffer();
  await answerer.setRemoteDescription(offer);

  assert.equal(answerer.signalingState, "have-remote-offer");
  assert.deepEqual(states, ["have-remote-offer"]);
});

test("setRemoteDescription ignores late duplicate native signalingstatechange", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("timing");

  const states = [];
  answerer.addEventListener("signalingstatechange", () => states.push(answerer.signalingState));

  const offer = await offerer.createOffer();
  await answerer.setRemoteDescription(offer);
  answerer._handleNativeEvent({ type: "signalingstatechange", state: "have-remote-offer" });
  await answerer.setRemoteDescription(offer);

  assert.equal(answerer.signalingState, "have-remote-offer");
  assert.deepEqual(states, ["have-remote-offer"]);
});

test("setLocalDescription emits repeated offer states across renegotiation", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("initial");

  const states = [];
  offerer.addEventListener("signalingstatechange", () => states.push(offerer.signalingState));

  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await answerer.setRemoteDescription(offer);
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answer);

  assert.equal(offerer.signalingState, "stable");
  offerer.createDataChannel("renegotiated");
  const reoffer = await offerer.createOffer();
  await offerer.setLocalDescription(reoffer);

  assert.equal(offerer.signalingState, "have-local-offer");
  assert.deepEqual(states, ["have-local-offer", "stable", "have-local-offer"]);
});

test("once event listeners are removed before invocation", () => {
  const target = new EventTarget();
  let calls = 0;
  target.addEventListener(
    "nested",
    () => {
      calls += 1;
      target.dispatchEvent(new Event("nested"));
    },
    { once: true },
  );

  target.dispatchEvent(new Event("nested"));
  assert.equal(calls, 1);
});

test("createDataChannel exposes core W3C attributes before negotiation", () => {
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel("chat", {
    ordered: false,
    maxRetransmits: 3,
    protocol: "test-protocol",
  });
  assert.equal(RTCDataChannel.length, 0);
  assert.throws(() => new RTCDataChannel(pc, dc._native), TypeError);

  assert.equal(dc.label, "chat");
  assert.equal(dc.ordered, false);
  assert.equal(dc.maxRetransmits, 3);
  assert.equal(dc.protocol, "test-protocol");
  assert.equal(dc.negotiated, false);
  assert.equal(dc.readyState, "connecting");
  assert.equal(dc.binaryType, "arraybuffer");
  assert.equal(dc.bufferedAmount, 0);
  assert.equal(dc.id, null);
  pc.close();
});

test("closed peer ignores late native datachannel events", async () => {
  const pc = new RTCPeerConnection();
  let dataChannelEvents = 0;
  pc.ondatachannel = () => {
    dataChannelEvents += 1;
  };

  pc.close();
  const nativeChannel = fakeNativeDataChannel();
  pc._handleNativeEvent({
    target: "peerconnection",
    type: "datachannel",
    channelId: nativeChannel.bindingId,
    channel: nativeChannel,
    channelReadyState: "open",
  });
  await delay(25);

  assert.equal(nativeChannel.isClosed, true);
  assert.equal(pc._channels.size, 0);
  assert.equal(pc._pendingDataChannelEvents.size, 0);
  assert.equal(dataChannelEvents, 0);
});

test("unclosed native peer with a data channel does not keep Node alive", async () => {
  const root = path.resolve(__dirname, "..");
  const script = `
    const { RTCPeerConnection } = require(${JSON.stringify(root)});
    const peerConnection = new RTCPeerConnection({ iceServers: [] });
    peerConnection.createDataChannel("unclosed-exit");
  `;
  const result = await runNodeScript(script);

  assert.deepEqual(result, { code: 0, signal: null, output: "" });
});

test("Worker cleanup preserves peers and constructors in other environments", async () => {
  const root = path.resolve(__dirname, "..");
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { RTCPeerConnection } = require(workerData);
    const pc = new RTCPeerConnection();
    pc.createDataChannel('worker');
    parentPort.on('message', async () => {
      await pc.createOffer();
      pc.close();
      parentPort.close();
    });
    parentPort.postMessage('ready');
  `;
  const script = `
    const assert = require('node:assert/strict');
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    const { RTCPeerConnection } = require(${JSON.stringify(root)});
    (async () => {
      const pc = new RTCPeerConnection();
      pc.createDataChannel('main');
      for (let i = 0; i < 3; i++) {
        const worker = new Worker(${JSON.stringify(workerScript)}, {
          eval: true, workerData: ${JSON.stringify(root)}
        });
        await once(worker, 'message');
        assert.equal(pc.createDataChannel('during-' + i).label, 'during-' + i);
        const exited = once(worker, 'exit');
        worker.postMessage('close');
        assert.equal((await exited)[0], 0);
        assert.equal((await pc.createOffer()).type, 'offer');
        assert.equal(pc.createDataChannel('after-' + i).label, 'after-' + i);
      }
      pc.close();
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  assert.deepEqual(await runNodeScript(script, 15000), { code: 0, signal: null, output: "" });
});

test("the addon stays loaded after the only Worker using it exits", async () => {
  const root = path.resolve(__dirname, "..");
  const script = `
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    (async () => {
      const worker = new Worker('require(' + ${JSON.stringify(JSON.stringify(root))} + ')', {
        eval: true
      });
      await once(worker, 'exit');
      const { sharedObjects } = process.report.getReport();
      console.log(sharedObjects.some(file => file.endsWith('webrtc_node.node')));
    })();
  `;
  assert.deepEqual(await runNodeScript(script, 15000), {
    code: 0,
    signal: null,
    output: "true\n",
  });
});

test("terminating a Worker with pending native callbacks leaves the main peer usable", async () => {
  const root = path.resolve(__dirname, "..");
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { RTCPeerConnection } = require(workerData);
    (async () => {
      const peers = [];
      for (let i = 0; i < 8; i++) {
        const pc = new RTCPeerConnection();
        peers.push(pc);
        pc.createDataChannel('pending-' + i);
        await pc.setLocalDescription(await pc.createOffer());
      }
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
      for (let i = 0; i < 3; i++) {
        const worker = new Worker(${JSON.stringify(workerScript)}, {
          eval: true, workerData: ${JSON.stringify(root)}
        });
        await once(worker, 'message');
        assert.equal(await worker.terminate(), 1);
        assert.equal((await pc.createOffer()).type, 'offer');
      }
      pc.close();
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  assert.deepEqual(await runNodeScript(script, 20000), { code: 0, signal: null, output: "" });
});

test("closing during queued peer operations aborts without accessing a closed native peer", async () => {
  const root = path.resolve(__dirname, "..");
  const script = `
    const assert = require('node:assert/strict');
    const { setTimeout: delay } = require('node:timers/promises');
    const { RTCPeerConnection } = require(${JSON.stringify(root)});
    (async () => {
      for (const nativeBacked of [false, true]) {
        const pc = new RTCPeerConnection();
        if (nativeBacked) pc.createDataChannel('offer');
        const pending = pc.createOffer();
        pc.close();
        assert.equal(await Promise.race([
          pending.then(() => 'resolved', () => 'rejected'), delay(30, 'pending')
        ]), 'pending');
        if (!nativeBacked) assert.equal(pc._native, null);
      }
      const offerer = new RTCPeerConnection();
      const answerer = new RTCPeerConnection();
      offerer.createDataChannel('answer');
      const offer = await offerer.createOffer();
      await answerer.setRemoteDescription(offer);
      const pending = answerer.createAnswer();
      answerer.close();
      offerer.close();
      assert.equal(await Promise.race([
        pending.then(() => 'resolved', () => 'rejected'), delay(30, 'pending')
      ]), 'pending');
      for (const candidate of ['', 'candidate:1 1 udp 2113929471 127.0.0.1 12345 typ host']) {
        const pc = new RTCPeerConnection();
        await pc.setRemoteDescription(offer);
        const previousSdp = pc.remoteDescription.sdp;
        const pending = pc.addIceCandidate({ candidate, sdpMLineIndex: 0 });
        pc.close();
        assert.equal(await Promise.race([
          pending.then(() => 'resolved', () => 'rejected'), delay(30, 'pending')
        ]), 'pending');
        assert.equal(pc.remoteDescription.sdp, previousSdp);
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  assert.deepEqual(await runNodeScript(script), { code: 0, signal: null, output: "" });
});

test("RTCDataChannel bufferedAmountLowThreshold uses unsigned long conversion", () => {
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel("threshold");

  dc.bufferedAmountLowThreshold = 5.9;
  assert.equal(dc.bufferedAmountLowThreshold, 5);
  dc.bufferedAmountLowThreshold = -1;
  assert.equal(dc.bufferedAmountLowThreshold, 4294967295);
  dc.bufferedAmountLowThreshold = 4294967296;
  assert.equal(dc.bufferedAmountLowThreshold, 0);
  dc.bufferedAmountLowThreshold = 4294967297;
  assert.equal(dc.bufferedAmountLowThreshold, 1);
  dc.bufferedAmountLowThreshold = Number.NaN;
  assert.equal(dc.bufferedAmountLowThreshold, 0);
  dc.bufferedAmountLowThreshold = {
    valueOf: () => 5,
    get [Symbol.toStringTag]() {
      throw new Error("unexpected toStringTag lookup");
    },
  };
  assert.equal(dc.bufferedAmountLowThreshold, 5);
  assert.throws(() => {
    dc.bufferedAmountLowThreshold = { valueOf: () => 1n };
  }, TypeError);
  assert.equal(dc.bufferedAmountLowThreshold, 5);

  assert.throws(() => {
    dc.bufferedAmountLowThreshold = 1n;
  }, TypeError);
  assert.throws(() => {
    dc.bufferedAmountLowThreshold = Symbol("threshold");
  }, TypeError);

  pc.close();
});

test("peer close cancels pending sends without late errors, sends or low events", async (t) => {
  for (const inFlight of [false, true]) {
    const peer = new RTCPeerConnection();
    t.after(() => peer.close());
    const events = [];
    const native = fakeNativeDataChannel();
    native.sendString = native.sendBinary = () => events.push("send");
    const channel = RTCDataChannel._fromNative(peer, native);
    channel.onclose = () => events.push("close");
    channel.onerror = () => events.push("error");
    channel.onbufferedamountlow = () => events.push("low");
    let reads = 0;
    let finish;
    const blocked = new Blob(["a"]);
    blocked.arrayBuffer = () => {
      ++reads;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    channel.send(blocked);
    channel.send("b");
    channel.send(Uint8Array.of(3));
    channel.send(blocked);
    if (inFlight) await new Promise(setImmediate);
    peer.close();
    assert.equal(channel.bufferedAmount, 4);
    await new Promise(setImmediate);
    assert.equal(channel._hasPendingSends(), false);
    finish?.(new ArrayBuffer(1));
    await new Promise(setImmediate);
    assert.equal(reads, Number(inFlight));
    assert.equal(channel.bufferedAmount, 4);
    assert.deepEqual(events, ["close"]);
  }
});

test("deferred admission accounts for native work and recovers on failure and handoff", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const native = fakeNativeDataChannel();
  native.availableSendBytes = 65;
  const sent = [];
  native.sendBinary = (data) => sent.push(data[0]);
  const channel = RTCDataChannel._fromNative(peer, native);
  const failed = new Blob(["x"]);
  failed.arrayBuffer = async () => {
    throw new Error("read failed");
  };
  const errors = [];
  channel.onerror = ({ error }) => errors.push([error.errorDetail, channel._deferredSendCost]);
  channel.send(failed);
  assert.throws(() => channel.send(""), { name: "OperationError" });
  await channel._sendTail;
  assert.deepEqual(errors, [["data-channel-failure", 0]]);
  native.availableSendBytes = 130;
  channel.send(new Blob(["A"]));
  const copy = Uint8Array.of(66);
  channel.send(copy);
  copy[0] = 0;
  assert.throws(() => channel.send(""), { name: "OperationError" });
  await channel._sendTail;
  assert.equal(channel._deferredSendCost, 0);
  channel.send(new Blob(["C"]));
  await channel._sendTail;
  assert.deepEqual(sent, [65, 66, 67]);
});

test("channel close drains mixed sends in order and reports a failed Blob read", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const events = [];
  const native = fakeNativeDataChannel();
  native.sendString = (value) => events.push(value);
  native.sendBinary = (value) => events.push(value[0]);
  const channel = RTCDataChannel._fromNative(peer, native);
  channel.onerror = ({ error }) => events.push(error.errorDetail);
  const failed = new Blob(["x"]);
  failed.arrayBuffer = async () => {
    throw new Error("read failed");
  };
  channel.send(new Blob(["A"]));
  channel.send(failed);
  channel.send("B");
  channel.send(Uint8Array.of(67));
  const closed = new Promise((resolve) => {
    channel.onclose = resolve;
  });
  channel.close();
  await closed;
  assert.deepEqual(events, [65, "data-channel-failure", "B", 67]);
  assert.equal(channel.bufferedAmount, 0);
});

test("channel close stops waiting for a Blob read after a minute", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const native = fakeNativeDataChannel();
  const sent = [];
  native.sendString = (value) => sent.push(value);
  native.sendBinary = (value) => sent.push(value);
  let closes = 0;
  const { close } = native;
  native.close = function () {
    closes += 1;
    close.call(this);
  };
  const channel = RTCDataChannel._fromNative(peer, native);
  const events = [];
  for (const type of ["error", "close"]) channel.addEventListener(type, () => events.push(type));
  const blob = new Blob(["x"]);
  let finishRead;
  blob.arrayBuffer = () =>
    new Promise((resolve) => {
      finishRead = resolve;
    });
  channel.send(blob);
  channel.send("behind the Blob");
  channel.close();
  const settle = async () => {
    for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
  };
  await settle();
  t.mock.timers.tick(59_000);
  await settle();
  assert.equal(channel.readyState, "closing");
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(100);
  await settle();
  t.mock.timers.tick(1);
  assert.equal(channel.readyState, "closed");
  finishRead(new ArrayBuffer(1));
  await settle();
  assert.deepEqual(sent, []);
  assert.deepEqual(events, ["close"]);
  assert.equal(closes, 1);
  assert.equal(channel._deferredSendCost, 0);
});

test("RTCDataChannel bufferedAmount waits for native queue drain", async (t) => {
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel("native-buffered");
  const nativeChannel = dc._native;
  let nativeBufferedAmount = 64;
  const fakeNativeChannel = Object.create(nativeChannel);
  Object.defineProperty(fakeNativeChannel, "bufferedAmount", {
    get() {
      return nativeBufferedAmount;
    },
  });
  dc._native = fakeNativeChannel;
  t.after(() => {
    dc._native = nativeChannel;
    pc.close();
  });

  let lowEvents = 0;
  dc.addEventListener("bufferedamountlow", () => {
    lowEvents += 1;
  });

  dc._increaseBufferedAmount(32);
  assert.equal(dc.bufferedAmount, 32);
  await delay(50);
  assert.equal(dc.bufferedAmount, 32);
  assert.equal(lowEvents, 0);

  nativeBufferedAmount = 0;
  const deadline = Date.now() + 1000;
  while (dc.bufferedAmount !== 0 && Date.now() < deadline) {
    await delay(10);
  }
  assert.equal(dc.bufferedAmount, 0);
  assert.equal(lowEvents, 1);
});

test("the final paired message observes native drain without a low-water listener", async (t) => {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => closeAll(a, b));
  const sender = RTCDataChannel._fromNative(a, fakeNativeDataChannel());
  const receiver = RTCDataChannel._fromNative(b, fakeNativeDataChannel());
  sender._pairedChannel = receiver;
  receiver._pairedChannel = sender;
  const delivered = [];
  receiver.onmessage = ({ data }) => delivered.push([data, sender.bufferedAmount]);
  sender.send("A");
  sender.send("B");
  // A native batch can beat the sender's scheduled drain check.
  const events = ["A", "B"].map((data) => ({ data, binary: false }));
  assert.equal(receiver._dispatchNativeMessageBatch(events), true);
  assert.equal(sender.bufferedAmount, 2);
  await new Promise(setImmediate);
  assert.deepEqual(delivered, [
    ["A", 2],
    ["B", 0],
  ]);
  assert.equal(sender._pendingPairedDeliveryBytes, 0);
});

test("a final receipt can beat native handoff and is released on drain or refill", async (t) => {
  for (const refill of [false, true]) {
    const a = new RTCPeerConnection();
    const b = new RTCPeerConnection();
    t.after(() => closeAll(a, b));
    const native = fakeNativeDataChannel();
    const sender = RTCDataChannel._fromNative(a, native);
    const receiver = RTCDataChannel._fromNative(b, fakeNativeDataChannel());
    receiver._pairedChannel = sender;
    sender._pairedChannel = receiver;
    const delivered = [];
    receiver.onmessage = ({ data }) => delivered.push([data, sender.bufferedAmount]);
    native.bufferedAmount = 1;
    sender.send("A");
    receiver._dispatchNativeMessageBatch([{ binary: false, data: "A" }]);
    await new Promise(setImmediate);
    const before = delivered.length;
    if (refill) sender.send("B");
    else native.bufferedAmount = 0;
    sender._handleNativeEvent({ type: "senddrain" });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    native.bufferedAmount = 0;
    sender._handleNativeEvent({ type: "senddrain" });
    assert.equal(before, 0);
    assert.deepEqual(delivered, [["A", refill ? 1 : 0]]);
  }
});

test("old paired receipts cannot drain same-task sends or deferred Blob bytes", async (t) => {
  for (const payload of ["C", Uint8Array.of(67), new Blob(["C"])]) {
    const a = new RTCPeerConnection();
    const b = new RTCPeerConnection();
    t.after(() => closeAll(a, b));
    const native = fakeNativeDataChannel();
    const sender = RTCDataChannel._fromNative(a, native);
    const receiver = RTCDataChannel._fromNative(b, fakeNativeDataChannel());
    sender._pairedChannel = receiver;
    receiver._pairedChannel = sender;
    const lows = [];
    sender.onbufferedamountlow = () => lows.push(sender.bufferedAmount);
    const first = waitFor(sender, "bufferedamountlow");
    sender.send("A");
    sender.send("B");
    await first;
    assert.equal(sender.bufferedAmount, 0);
    const messages = [];
    let afterSend;
    const delivered = new Promise((resolve) => {
      receiver.onmessage = ({ data }) => {
        messages.push(data);
        if (data === "A") {
          sender.send(payload);
          queueMicrotask(() => {
            afterSend = [sender.bufferedAmount, messages.length];
          });
        }
        if (messages.length === 2) resolve();
      };
    });
    native.bufferedAmount = 1;
    receiver._queueMessageEvents(["A", "B"].map((data) => ({ data, binary: false })));
    await delivered;
    await sender._sendTail;
    assert.deepEqual(afterSend, [1, 1]);
    assert.deepEqual(messages, ["A", "B"]);
    assert.equal(sender.bufferedAmount, 1);
    assert.equal(sender._pendingPairedDeliveryBytes, 1);
    assert.deepEqual(lows, [0]);
    const second = waitFor(sender, "bufferedamountlow");
    native.bufferedAmount = 0;
    sender._handleNativeEvent({ type: "senddrain" });
    assert.equal(sender.bufferedAmount, 1);
    await second;
    assert.deepEqual(lows, [0, 0]);
  }
});

for (const negotiated of [false, true]) {
  test(`paired native drain tracks repeated bursts (negotiated=${negotiated})`, async (t) => {
    const a = new RTCPeerConnection();
    const b = new RTCPeerConnection();
    t.after(() => closeAll(a, b));
    const options = negotiated ? { negotiated: true, id: 4 } : {};
    const sender = a.createDataChannel("bursts", options);
    const incoming = negotiated
      ? b.createDataChannel("bursts", options)
      : waitFor(b, "datachannel").then((event) => event.channel);
    await exchangeOfferAnswer(a, b);
    const receiver = await incoming;
    await Promise.all([waitForOpen(sender), waitForOpen(receiver)]);
    assert.ok(sender._pairedChannel === receiver);
    assert.ok(sender._native.bindingId > 0 && receiver._native.bindingId > 0);
    assert.ok(sender._native.isOpen && receiver._native.isOpen);

    const received = [];
    receiver._gateMessageEventsUntilConsumer();
    const { count: total } = await sendBufferedBursts(sender, () => {
      receiver.onmessage = ({ data }) => received.push(new DataView(data).getUint32(0, true));
    });
    const deadline = Date.now() + 10000;
    while (received.length < total && Date.now() < deadline) await delay(5);
    assert.deepEqual(
      received,
      Array.from({ length: total }, (_, i) => i),
    );
    assert.equal(sender._pendingPairedDeliveryBytes, 0);
  });
}

async function openNativePair(t) {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("native-pair");
  const incoming = waitFor(answerer, "datachannel");
  await exchangeOfferAnswer(offerer, answerer);
  const { channel: remote } = await incoming;
  await Promise.all([waitForOpen(local), waitForOpen(remote)]);
  assert.ok(local._native.isOpen && remote._native.isOpen);
  return { local, remote };
}

test("paired native sends preserve FIFO and drain bufferedAmount", async (t) => {
  const { local, remote } = await openNativePair(t);
  const messagesPromise = collectMessages(remote, 2);
  local.send("a");
  local.send("b");

  assert.equal(local.bufferedAmount, 2);
  assert.deepEqual(await messagesPromise, ["a", "b"]);
  assert.equal(local.bufferedAmount, 0);
});

test("paired native binary sends copy bytes without calling source buffer properties", async (t) => {
  const { local, remote } = await openNativePair(t);
  const messages = collectMessages(remote, 1);
  const buffer = Uint8Array.of(0, 1, 2, 3, 0).buffer;
  Object.defineProperty(buffer, "slice", {
    get() {
      throw new Error("unexpected ArrayBuffer.slice getter");
    },
  });
  local.send(new DataView(buffer, 1, 3));
  new Uint8Array(buffer).fill(0xff);
  const [received] = await messages;
  assert.deepEqual(Array.from(new Uint8Array(received)), [1, 2, 3]);
});

test("RTCDataChannelEvent requires and exposes a channel", () => {
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel("events");
  const event = new RTCDataChannelEvent("datachannel", { channel: dc });
  assert.equal(event.channel, dc);
  assert.throws(() => new RTCDataChannelEvent("datachannel", {}), TypeError);
  pc.close();
});

test("RTCPeerConnectionIceErrorEvent exposes ICE error details", () => {
  const event = new RTCPeerConnectionIceErrorEvent("icecandidateerror", {
    address: "192.0.2.1",
    port: 3478,
    url: "turn:turn.example.org",
    errorCode: 701,
    errorText: "server unreachable",
  });

  assert.equal(event.type, "icecandidateerror");
  assert.equal(event.address, "192.0.2.1");
  assert.equal(event.port, 3478);
  assert.equal(event.url, "turn:turn.example.org");
  assert.equal(event.errorCode, 701);
  assert.equal(event.errorText, "server unreachable");
});

test("RTCPeerConnection exposes the icecandidateerror handler attribute", () => {
  const pc = new RTCPeerConnection();
  let received = null;

  assert.equal(pc.onicecandidateerror, null);
  pc.onicecandidateerror = (event) => {
    received = event;
  };
  pc.dispatchEvent(
    new RTCPeerConnectionIceErrorEvent("icecandidateerror", {
      errorCode: 701,
      errorText: "server unreachable",
    }),
  );

  assert.equal(received instanceof RTCPeerConnectionIceErrorEvent, true);
  assert.equal(received.errorCode, 701);
  pc.close();
});

test("generateCertificate returns a native-backed RTCCertificate", async (t) => {
  const certificate = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
  });
  const fingerprints = certificate.getFingerprints();

  assert.equal(certificate instanceof RTCCertificate, true);
  assert.equal(certificate.expires > Date.now(), true);
  assert.equal(fingerprints.length >= 1, true);
  assert.match(fingerprints[0].value, /^([0-9a-f]{2}:)+[0-9a-f]{2}$/);

  const pc = new RTCPeerConnection({ certificates: [certificate] });
  t.after(() => closeAllAndWait(pc));
  pc.createDataChannel("cert");
  const offer = await pc.createOffer();
  assert.match(
    offer.sdp,
    new RegExp(`a=fingerprint:${fingerprints[0].algorithm} ${fingerprints[0].value.toUpperCase()}`),
  );
  pc.close();
});

test("generateCertificate rejects string-form algorithms", async () => {
  await assert.rejects(
    RTCPeerConnection.generateCertificate("ECDSA"),
    (error) => error.name === "NotSupportedError",
  );
});

test("close keeps the last iceGatheringState", async (t) => {
  const unused = new RTCPeerConnection();
  unused.close();
  assert.equal(unused.iceGatheringState, "new");

  const states = [];
  for (const last of ["gathering", "complete"]) {
    const pc = new RTCPeerConnection();
    t.after(() => pc.close());
    pc.createDataChannel("gathering");
    const reached = new Promise((resolve) => {
      pc.addEventListener("icegatheringstatechange", () => {
        states.push(pc.iceGatheringState);
        if (pc.iceGatheringState !== last) return;
        pc.close();
        resolve();
      });
    });
    await pc.setLocalDescription();
    await reached;
    assert.equal(pc.iceGatheringState, last);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(states, ["gathering", "gathering", "complete"]);
});

test("local channels start connecting even when native creation completes synchronously", (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  pc._createNativeDataChannel = fakeNativeDataChannel;
  const channel = pc.createDataChannel("late");
  assert.equal(channel.readyState, "connecting");
  assert.throws(() => channel.send("early"), { name: "InvalidStateError" });

  let opens = 0;
  channel.onopen = () => opens++;
  channel._handleNativeEvent({ type: "open" });
  assert.equal(channel.readyState, "open");
  channel._handleNativeEvent({ type: "open" });
  assert.equal(opens, 1);
});

test("createDataChannel rejects duplicate negotiated ids until the channel closes", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => closeAllAndWait(pc));
  const first = pc.createDataChannel("first", { negotiated: true, id: 7 });

  assert.throws(
    () => pc.createDataChannel("duplicate", { negotiated: true, id: 7 }),
    (error) => error.name === "OperationError",
  );

  const closed = waitFor(first, "close");
  first.close();
  await closed;

  assert.equal(first.id, 7);
  assert.equal(pc._usedDataChannelIds.has(7), false);
  const reused = pc.createDataChannel("reused", { negotiated: true, id: 7 });
  assert.equal(reused.id, 7);
  pc.close();
});

test("createDataChannel preserves W3C high negotiated id construction", () => {
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("high-id", { negotiated: true, id: 65534 });

  assert.equal(channel.id, 65534);
  assert.equal(channel.negotiated, true);
  assert.equal(channel.readyState, "connecting");
  assert.throws(
    () => pc.createDataChannel("duplicate-high-id", { negotiated: true, id: 65534 }),
    (error) => error.name === "OperationError",
  );

  pc.close();
});

test("ICE connectivity alone does not publish SCTP stream limits", async (t) => {
  const config = { iceTransportPolicy: "relay", iceServers: [] };
  const a = new RTCPeerConnection(config);
  const b = new RTCPeerConnection(config);
  t.after(() => closeAllAndWait(a, b));
  a.createDataChannel("control");
  await exchangeSessionDescriptions(a, b);
  assert.notEqual(a._native.connectionState, "connected");
  // Exercise the interval between an ICE check and the SCTP handshake.
  a._iceConnectionState = "connected";
  a._sctpConnectedTransitionReady = true;
  a._updateSctpTransport();
  assert.equal(a.sctp.state, "connecting");
  assert.equal(a.sctp.maxChannels, null);
  const high = a.createDataChannel("high", { negotiated: true, id: 65534 });
  assert.equal(high.readyState, "connecting");
});

test("SCTP stream limits close preallocated channels and reject new out-of-range IDs", async (t) => {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => closeAllAndWait(a, b));
  const invalid = a.createDataChannel("out-of-range", { negotiated: true, id: 65534 });
  const valid = a.createDataChannel("control", { negotiated: true, id: 2 });
  const remote = b.createDataChannel("control", { negotiated: true, id: 2 });
  const events = [];
  invalid.onopen = () => events.push("open");
  invalid.onerror = ({ error }) => events.push([error.errorDetail, invalid.readyState]);
  invalid.onclose = () => events.push(["close", invalid.readyState]);
  a.onsignalingstatechange = () => {
    if (a.sctp)
      a.sctp.onstatechange = () => {
        events.push(a.sctp.state);
        if (a.sctp.state === "connected") invalid._handleNativeEvent({ type: "open" });
      };
  };
  exchangeIceCandidates(a, b);
  await exchangeSessionDescriptions(a, b);
  await waitForSctpConnected(a, b);
  await Promise.all([waitForOpen(valid), waitForOpen(remote)]);
  const max = a.sctp.maxChannels;
  assert.equal(max, a._native.maxDataChannelId + 1);
  assert.equal(max, b.sctp.maxChannels);
  const before = a._channels.size;
  assert.throws(() => a.createDataChannel("overflow", { negotiated: true, id: max }), {
    name: "OperationError",
  });
  assert.equal(a._channels.size, before);
  const last = a.createDataChannel("last", { negotiated: true, id: max - 1 });
  await waitForOpen(last);
  const received = waitFor(remote, "message");
  valid.send("still open");
  assert.equal((await received).data, "still open");
  assert.deepEqual(events, ["connected", ["data-channel-failure", "closed"], ["close", "closed"]]);
  assert.equal(a._usedDataChannelIds.has(65534), false);
  assert.equal(a._channels.has(invalid._native.bindingId), false);
});

test("restartIce renegotiates without closing data channels", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("restart", { negotiated: true, id: 5 });
  const remote = answerer.createDataChannel("restart", { negotiated: true, id: 5 });
  exchangeIceCandidates(offerer, answerer);

  await exchangeSessionDescriptions(offerer, answerer);
  await waitForSctpConnected(offerer, answerer);
  await Promise.all([waitForOpen(local), waitForOpen(remote)]);
  assert.equal(local.negotiated, true);
  assert.equal(remote.negotiated, true);
  assert.equal(local.readyState, "open");
  assert.equal(remote.readyState, "open");

  const previousIceUfrag = descriptionIceUfrag(offerer.localDescription);
  offerer.restartIce();
  const restartOffer = await offerer.createOffer();
  assert.notEqual(descriptionIceUfrag(restartOffer), previousIceUfrag);
  await offerer.setLocalDescription(restartOffer);
  await answerer.setRemoteDescription(offerer.localDescription);
  const previousAnswerUfrag = descriptionIceUfrag(answerer.currentLocalDescription);
  const restartAnswer = await answerer.createAnswer();
  assert.notEqual(descriptionIceUfrag(restartAnswer), previousAnswerUfrag);
  await answerer.setLocalDescription(restartAnswer);
  await offerer.setRemoteDescription(answerer.localDescription);

  assert.notEqual(local.readyState, "closed");
  assert.notEqual(remote.readyState, "closed");
  await Promise.all([waitForOpen(local), waitForOpen(remote)]);
  const messages = collectMessages(remote, 1);
  local.send("after restart");
  assert.deepEqual(await messages, ["after restart"]);

  offerer.close();
  answerer.close();
});

test("serialized ICE restart offers support applying the answer on the caller first", async (t) => {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => closeAllAndWait(a, b));
  const local = a.createDataChannel("restart-answer");
  const incoming = waitFor(b, "datachannel");
  await exchangeOfferAnswer(a, b);
  const { channel: remote } = await incoming;
  await Promise.all([waitForOpen(local), waitForOpen(remote)]);
  a.restartIce();
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription.toJSON());
  const answer = await b.createAnswer();
  await a.setRemoteDescription(answer);
  await b.setLocalDescription(answer);
  assert.equal(a.signalingState, "stable");
  assert.equal(b.signalingState, "stable");
  const received = collectMessages(remote, 1);
  local.send("after serialized offer");
  assert.deepEqual(await received, ["after serialized offer"]);
});

test("restartIce has no effect after close", () => {
  const pc = new RTCPeerConnection();
  pc.close();
  assert.doesNotThrow(() => pc.restartIce());
});

test("transport facades are created by RTCPeerConnection, not public constructors", () => {
  assert.throws(() => new RTCIceTransport(), TypeError);
  assert.throws(() => new RTCDtlsTransport(), TypeError);
  assert.throws(() => new RTCSctpTransport(), TypeError);
});

test("SCTP starts at 65536 bytes before negotiation, including after rollback", async (t) => {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => closeAllAndWait(a, b));
  a.createDataChannel("initial-limit");
  for (let i = 0; i < 2; ++i) {
    await a.setLocalDescription();
    await b.setRemoteDescription(descriptionWithMaxMessageSize(a.localDescription, 4096));
    for (const pc of [a, b]) {
      assert.equal(pc.sctp.maxMessageSize, 65536);
      assert.equal(pc.sctp.maxChannels, null);
    }
    if (i === 0) {
      await a.setLocalDescription({ type: "rollback" });
      await b.setRemoteDescription({ type: "rollback" });
      assert.equal(a.sctp, null);
      assert.equal(b.sctp, null);
    }
  }
  await b.setLocalDescription();
  assert.equal(b.sctp.maxMessageSize, 4096);
});

test("data-channel DTLS transport is new before remote description", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => closeAllAndWait(pc));
  pc.createDataChannel("dtls-state");

  await pc.setLocalDescription();

  assert.equal(pc.sctp instanceof RTCSctpTransport, true);
  assert.equal(pc.sctp.state, "connecting");
  assert.equal(pc.sctp.transport.state, "new");
  assert.deepEqual(pc.sctp.transport.getRemoteCertificates(), []);

  pc.close();
});

test("ICE delivers only current transitions, including pair switches and loss", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
  pc._localDescription = { type: "offer", sdp };
  pc._remoteDescription = { type: "answer", sdp };
  pc._updateSctpTransport();
  const ice = pc.sctp.transport.iceTransport;
  const changes = [];
  const record = ({ type }) =>
    changes.push([
      type,
      ice.state,
      pc.iceConnectionState,
      ice.getSelectedCandidatePair()?.remote.port ?? null,
    ]);
  ice.onstatechange = record;
  ice.onselectedcandidatepairchange = record;
  pc.oniceconnectionstatechange = record;
  pc.onconnectionstatechange = record;
  const endpoint = (port) => ({
    candidate: `candidate:1 1 UDP 123 192.0.2.1 ${port} typ host`,
    sdpMid: "0",
  });
  const notify = (state, port) =>
    pc._handleNativeEvent({
      type: "iceconnectionstatechange",
      state,
      pair: port ? { local: endpoint(8000), remote: endpoint(port) } : null,
    });
  notify("checking");
  const late = [];
  ice.addEventListener("statechange", () => late.push(ice.state));
  notify("checking");
  notify("connected", 8001);
  notify("connected", 8001);
  notify("connected", 8002);
  notify("disconnected");
  await new Promise(setImmediate);
  assert.deepEqual(late, ["connected", "disconnected"]);
  const events = (state, port, ...types) => types.map((type) => [type, state, state, port]);
  assert.deepEqual(changes, [
    ...events("checking", null, "statechange", "iceconnectionstatechange", "connectionstatechange"),
    ...events(
      "connected",
      8001,
      "selectedcandidatepairchange",
      "statechange",
      "iceconnectionstatechange",
    ),
    ...events("connected", 8002, "selectedcandidatepairchange"),
    ...events(
      "disconnected",
      null,
      "selectedcandidatepairchange",
      "statechange",
      "iceconnectionstatechange",
    ),
  ]);
});

test("data-channel negotiation exposes an SCTP transport facade", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("sctp");

  assert.equal(offerer.sctp, null);
  await exchangeOfferAnswer(offerer, answerer);

  assert.equal(offerer.sctp instanceof RTCSctpTransport, true);
  assert.equal(answerer.sctp instanceof RTCSctpTransport, true);
  assert.equal(offerer.sctp.transport instanceof RTCDtlsTransport, true);
  assert.equal(answerer.sctp.transport instanceof RTCDtlsTransport, true);
  assert.equal(offerer.sctp.transport.iceTransport instanceof RTCIceTransport, true);
  assert.equal(answerer.sctp.transport.iceTransport instanceof RTCIceTransport, true);
  assert.equal(offerer.sctp.transport.iceTransport.role, "controlling");
  assert.equal(answerer.sctp.transport.iceTransport.role, "controlled");
  await Promise.all([
    waitForState(offerer.sctp, "connected"),
    waitForState(answerer.sctp, "connected"),
  ]);
  assert.equal(offerer.sctp.state, "connected");
  assert.equal(answerer.sctp.state, "connected");
  assert.equal(typeof offerer.sctp.maxMessageSize, "number");
  assert.equal(typeof answerer.sctp.maxMessageSize, "number");

  offerer.close();
  assert.equal(offerer.sctp.state, "closed");
  answerer.close();
});

test("parameterless answer is applied during repeated data-channel renegotiation", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("renegotiate");

  for (const value of [1, 2, 0, 1]) {
    await offerer.setLocalDescription();
    await answerer.setRemoteDescription(
      descriptionWithMaxMessageSize(offerer.localDescription, value),
    );
    assert.equal(answerer.signalingState, "have-remote-offer");

    await answerer.setLocalDescription();
    assert.equal(answerer.signalingState, "stable");
    assert.equal(answerer.sctp instanceof RTCSctpTransport, true);
    if (value > 0) assert.equal(answerer.sctp.maxMessageSize, value);
    else assert.equal(answerer.sctp.maxMessageSize > 0, true);

    await offerer.setRemoteDescription(answerer.localDescription);
    assert.equal(offerer.signalingState, "stable");
  }

  offerer.close();
  answerer.close();
});

test("connected data-channel ICE transport does not remain new while candidates exist", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("ice-gathering", { negotiated: true, id: 11 });
  answerer.createDataChannel("ice-gathering", { negotiated: true, id: 11 });

  await exchangeOfferAnswer(offerer, answerer);
  await waitForSctpConnected(offerer, answerer);

  const allowedStates = new Set(["gathering", "complete"]);
  assert.equal(allowedStates.has(offerer.sctp.transport.iceTransport.gatheringState), true);
  assert.equal(allowedStates.has(answerer.sctp.transport.iceTransport.gatheringState), true);

  offerer.close();
  answerer.close();
});

test("a selected native endpoint identifies the matching signaled candidate", (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const host = (port) =>
    new RTCIceCandidate({
      candidate: `candidate:1 1 UDP 100 192.0.2.1 ${port} typ host`,
      sdpMid: "0",
    });
  pc._localDescription = {
    type: "offer",
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
  };
  pc._iceConnectionState = "connected";
  pc._updateSctpTransport();
  const ice = pc.sctp.transport.iceTransport;
  pc._remoteIceCandidates = [host(5000), host(5001)];
  const remote = {
    candidate: "candidate:2 1 UDP 99 192.0.2.1 5001 typ prflx",
    sdpMid: "0",
    address: "192.0.2.1",
    port: 5001,
    protocol: "udp",
  };
  remote.peerReflexive = true;
  remote.component = 1;
  const announce = (generation) =>
    pc._handleNativeEvent({
      type: "iceconnectionstatechange",
      state: "connected",
      localUfrag: "local",
      remoteUfrag: generation,
      pair: { local: host(4000).toJSON(), remote },
    });
  assert.equal(new RTCIceCandidate(remote).address, null);
  announce("first");
  assert.equal(ice.getSelectedCandidatePair().remote.address, null);
  const matching = new RTCIceCandidate({ ...host(5001).toJSON(), usernameFragment: "first" });
  ice._rememberSignaledAddress(matching);
  const selected = ice.getSelectedCandidatePair().remote;
  assert.equal(selected.address, matching.address);
  assert.equal(selected.candidate, "");
  assert.deepEqual(candidateTransportEndpoint(selected), candidateTransportEndpoint(matching));
  remote.port = 5002;
  assert.equal(ice.getSelectedCandidatePair().remote.port, 5001);
  announce("next");
  assert.equal(ice.getSelectedCandidatePair().remote.address, null);
  assert.equal(ice.getSelectedCandidatePair().remote.port, 5002);
});

test("connected data-channel ICE transports expose candidate pairs", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("ice-transport");
  const remotePromise = waitFor(answerer, "datachannel");

  // An early check can select a peer-reflexive address. Assert visibility
  // only after both peers have explicitly signaled their candidates.
  async function signal(source, target) {
    const candidates = [];
    source.onicecandidate = ({ candidate }) => {
      if (candidate) candidates.push(candidate.toJSON());
    };
    await source.setLocalDescription();
    while (source.iceGatheringState !== "complete")
      await waitFor(source, "icegatheringstatechange");
    const description = source.localDescription.toJSON();
    description.sdp = description.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm, "");
    await target.setRemoteDescription(description);
    assert.ok(candidates.some(({ candidate }) => candidate));
    for (const candidate of candidates) await target.addIceCandidate(candidate);
  }
  await signal(offerer, answerer);
  await signal(answerer, offerer);
  const remote = (await remotePromise).channel;
  await waitForOpen(local);
  await waitForOpen(remote);
  await waitForSctpConnected(offerer, answerer);

  const offererIce = offerer.sctp.transport.iceTransport;
  const answererIce = answerer.sctp.transport.iceTransport;
  const [offererPair, answererPair] = await Promise.all([
    waitForSelectedCandidatePair(offererIce),
    waitForSelectedCandidatePair(answererIce),
  ]);
  const allowedStates = new Set(["gathering", "complete"]);

  assert.equal(allowedStates.has(offererIce.gatheringState), true);
  assert.equal(allowedStates.has(answererIce.gatheringState), true);
  assert.equal(offererPair instanceof RTCIceCandidatePair, true);
  assert.equal(answererPair instanceof RTCIceCandidatePair, true);
  assert.equal(offererPair.local instanceof RTCIceCandidate, true);
  assert.equal(offererPair.remote instanceof RTCIceCandidate, true);
  assert.equal(answererPair.local instanceof RTCIceCandidate, true);
  assert.equal(answererPair.remote instanceof RTCIceCandidate, true);
  assert.equal(typeof offererPair.local.address, "string");
  assert.equal(typeof answererPair.local.address, "string");
  assert.equal(typeof offererPair.remote.address, "string");
  assert.equal(typeof answererPair.remote.address, "string");
  for (const pc of [offerer, answerer]) {
    const { local, remote } = pc._native.selectedCandidatePair();
    for (const candidate of [local, remote]) {
      assert.equal(typeof candidate.address, "string");
      assert.equal(typeof candidate.port, "number");
      assert.equal(candidate.protocol, "udp");
    }
  }
  assert.deepEqual(
    candidateTransportEndpoint(offererPair.local),
    candidateTransportEndpoint(answererPair.remote),
  );
  assert.deepEqual(
    candidateTransportEndpoint(offererPair.remote),
    candidateTransportEndpoint(answererPair.local),
  );
  assert.equal(offerer.sctp.transport.getRemoteCertificates()[0] instanceof ArrayBuffer, true);
  assert.equal(answerer.sctp.transport.getRemoteCertificates()[0] instanceof ArrayBuffer, true);
  assert.equal(offerer.sctp.transport.getRemoteCertificates()[0].byteLength > 0, true);
  assert.equal(answerer.sctp.transport.getRemoteCertificates()[0].byteLength > 0, true);

  offerer.close();
  answerer.close();
});

test("unconnected ICE transport does not expose libdatachannel native selected pair", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  offerer.createDataChannel("unconnected");

  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await answerer.setRemoteDescription(offer);
  const answer = await answerer.createAnswer();
  await offerer.setRemoteDescription(answer);
  await delay(100);

  const iceTransport = offerer.sctp.transport.iceTransport;
  assert.deepEqual(iceTransport.getRemoteCandidates(), []);
  assert.equal(iceTransport.getSelectedCandidatePair(), null);

  offerer.close();
  answerer.close();
});

test("remote peer close disconnects the surviving data-channel ICE transport", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("remote-close", { negotiated: true, id: 3 });
  const remote = answerer.createDataChannel("remote-close", { negotiated: true, id: 3 });

  await exchangeOfferAnswer(offerer, answerer);
  assert.equal(local.negotiated, true);
  assert.equal(remote.negotiated, true);
  await waitForSctpConnected(offerer, answerer);

  const iceTransport = offerer.sctp.transport.iceTransport;
  const disconnected = waitForState(iceTransport, "disconnected");
  answerer.close();
  await disconnected;

  assert.equal(offerer.signalingState, "stable");
  assert.equal(offerer.iceConnectionState, "disconnected");
  assert.equal(iceTransport.state, "disconnected");

  offerer.close();
});

test("two peers negotiate a data channel and exchange a string message", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("chat");
  const remotePromise = waitFor(answerer, "datachannel");

  await exchangeOfferAnswer(offerer, answerer);

  const remoteEvent = await remotePromise;
  const remote = remoteEvent.channel;
  assert.equal(remote.label, "chat");
  assert.equal(["connecting", "open"].includes(remote.readyState), true);

  await waitForOpen(local);
  await waitForOpen(remote);

  const messagePromise = waitFor(remote, "message");
  local.send("hello");
  const message = await messagePromise;
  assert.equal(message.data, "hello");

  offerer.close();
  answerer.close();
});

test("data-channel opening burst is delivered after the datachannel event task", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("burst");
  const toSend = Array.from({ length: 100 }, (_, index) => `message ${index}`);

  const blastMessages = (channel) => {
    assert.equal(channel.readyState, "open");
    for (const message of toSend) channel.send(message);
  };

  local.onopen = () => blastMessages(local);
  const remotePromise = new Promise((resolve) => {
    answerer.ondatachannel = ({ channel }) => {
      blastMessages(channel);
      resolve(channel);
    };
  });
  const receivedLocal = collectMessages(local, toSend.length);

  await exchangeOfferAnswer(offerer, answerer);

  const remote = await remotePromise;
  assert.deepEqual(await collectMessages(remote, toSend.length), toSend);
  assert.deepEqual(await receivedLocal, toSend);

  offerer.close();
  answerer.close();
});

test("SCTP failure dispatch does not depend on registered close listeners", (t) => {
  for (const remoteClosing of [false, true]) {
    for (const observeError of [true, false]) {
      for (const observeClose of [false, true]) {
        const peer = new RTCPeerConnection();
        t.after(() => peer.close());
        const channel = RTCDataChannel._fromNative(peer, fakeNativeDataChannel());
        const events = [];
        if (observeError) channel.onerror = ({ error }) => events.push(error.errorDetail);
        if (observeClose) channel.onclose = () => events.push("close");
        peer._connectionState = "failed";
        if (remoteClosing) {
          channel._readyState = "closing";
          channel._finishRemoteClose();
        } else {
          channel._handlePeerConnectionFailure();
        }
        assert.equal(channel.readyState, "closed");
        assert.deepEqual(events, [
          ...(observeError ? ["sctp-failure"] : []),
          ...(observeClose ? ["close"] : []),
        ]);
      }
    }
  }
});

test("remote peer failure does not discard messages already received", async (t) => {
  for (const channelCloseFirst of [false, true]) {
    const peer = new RTCPeerConnection();
    t.after(() => closeAll(peer));
    const channel = peer.createDataChannel("receive-before-close");
    channel._readyState = "open";
    const events = [];
    channel.addEventListener("message", ({ data }) => events.push(data));
    channel.addEventListener("error", ({ error }) => events.push(error.errorDetail));
    channel.addEventListener("close", () => events.push("close"));
    const closed = waitFor(channel, "close");
    peer._handleNativeEvent({
      target: "datachannel",
      channelId: channel._native.bindingId,
      type: "message",
      binary: false,
      data: "last message",
    });
    if (channelCloseFirst) {
      peer._handleNativeEvent({
        target: "datachannel",
        channelId: channel._native.bindingId,
        type: "close",
      });
    }
    peer._handleNativeEvent({ type: "iceconnectionstatechange", state: "closed" });
    peer._handleNativeEvent({ type: "connectionstatechange", state: "closed" });
    assert.equal(channel.readyState, "open");
    // An open channel accepts data, which then stays buffered.
    for (const data of ["four", new Uint8Array(4), new Blob(["four"])]) channel.send(data);
    assert.equal(channel.bufferedAmount, 12);
    channel._handleNativeEvent({ type: "message", data: "late", binary: false });
    channel._queueMessageEvents([{ data: "late batch", binary: false }]);
    await closed;
    assert.deepEqual(events, ["last message", "sctp-failure", "close"]);
    assert.equal(channel.bufferedAmount, 12);
    assert.throws(() => channel.send("after close"), { name: "InvalidStateError" });
  }
});

// Inject native traffic only after simulating the native open notification.
function openForDelivery(peer, label) {
  const channel = peer.createDataChannel(label);
  channel._handleNativeEvent({ type: "open" });
  return channel;
}

test("a local close in a microtask stops a queued receive batch", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channel = openForDelivery(pc, "stop-batch");
  const seen = [];
  const closed = waitFor(channel, "close");
  channel.onmessage = ({ data }) => {
    seen.push([data, channel.readyState]);
    queueMicrotask(() => channel.close());
  };
  channel._queueMessageEvents(["one", "two", "three"].map((data) => ({ data, binary: false })));
  await closed;
  assert.deepEqual(seen, [["one", "open"]]);
  assert.equal(channel._queuedMessageEvents.length, 0);
});

test("each binary message in a native batch uses the receiver's current binaryType", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channel = openForDelivery(pc, "binary-type");
  const received = [];
  const done = new Promise((resolve) => {
    channel.onmessage = ({ data }) => {
      received.push(data);
      channel.binaryType = received.length === 1 ? "blob" : "arraybuffer";
      if (received.length === 3) resolve();
    };
  });
  const id = channel._native.bindingId;
  const bytes = Uint8Array.of(7).buffer;
  pc._handleNativeMessages(Uint32Array.of(id, id, id), [bytes, bytes, bytes]);
  await done;
  assert.deepEqual(
    received.map((value) => value.constructor),
    [ArrayBuffer, Blob, ArrayBuffer],
  );
});

test("only unannounced bindings buffer early events and stream reuse cannot revive a binding", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const incoming = fakeNativeDataChannel();
  const id = incoming.bindingId;
  let pending = true;
  peer._native = {
    isDataChannelPending: (binding) => pending && binding === id,
    close() {},
  };
  const delivered = [];
  const announce = (native) =>
    peer._handleNativeEvent({
      target: "peerconnection",
      type: "datachannel",
      channel: native,
      channelId: native.bindingId,
      channelReadyState: "open",
    });
  const single = (type, data) =>
    peer._handleNativeEvent({
      target: "datachannel",
      type,
      channelId: id,
      binary: false,
      data,
    });
  let closes = 0;
  peer.ondatachannel = ({ channel }) => {
    delivered.push("announced");
    channel.onmessage = ({ data }) => delivered.push(data);
    channel.onclose = () => ++closes;
  };
  single("message", "first");
  peer._handleNativeMessages(Uint32Array.of(id, id), ["second", "third"]);
  assert.equal(peer._pendingNativeDataChannelEvents.get(id).length, 3);
  pending = false;
  announce(incoming);
  const channel = peer._channels.get(id);
  const message = waitFor(channel, "message");
  single("message", "fourth");
  await message;
  while (delivered.length < 5) await waitFor(channel, "message");
  assert.deepEqual(delivered, ["announced", "first", "second", "third", "fourth"]);
  channel._handleClose();
  assert.equal(closes, 1);
  const replacement = { ...fakeNativeDataChannel(), bindingId: id + 1, id: incoming.id };
  const announced = waitFor(peer, "datachannel");
  announce(replacement);
  const current = waitFor((await announced).channel, "message");
  single("close");
  single("message", "retired");
  peer._handleNativeMessages(Uint32Array.of(id, id, id + 1), ["old", "old", "current"]);
  await current;
  assert.equal(peer._pendingNativeDataChannelEvents.size, 0);
  assert.equal(closes, 1);
  assert.deepEqual(delivered.slice(5), ["announced", "current"]);
});

test("a backlog at channel announcement leaves the announcement queue in one task per message run", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const incoming = fakeNativeDataChannel();
  const id = incoming.bindingId;
  const target = { target: "datachannel", channelId: id };
  peer._native = { isDataChannelPending: () => true, close() {} };
  const count = 2000;
  const sendRun = (start) =>
    peer._handleNativeMessages(
      new Uint32Array(count).fill(id),
      Array.from({ length: count }, (_, i) => String(start + i)),
    );
  const nextTask = () => new Promise(setImmediate);

  sendRun(0);
  peer._handleNativeEvent({ ...target, type: "senddrain" });
  sendRun(count);
  peer._handleNativeEvent({
    target: "peerconnection",
    type: "datachannel",
    channel: incoming,
    channelId: id,
    channelReadyState: "open",
  });
  const { channel } = await waitFor(peer, "datachannel");
  const received = [];
  let microtasks = 0;
  channel.onmessage = ({ data }) => {
    // Every message still needs its own task, with microtasks run in between.
    assert.equal(microtasks, received.length);
    received.push(Number(data));
    queueMicrotask(() => microtasks++);
  };
  const closed = waitFor(channel, "close");
  // These arrive while the backlog is draining and must stay behind it.
  sendRun(count * 2);
  peer._handleNativeEvent({ ...target, type: "close" });

  // Two message runs, one event between them and the trailing close, plus one spare turn.
  for (let turn = 0; turn < 5; turn++) await nextTask();
  assert.equal(channel._queuedNativeEvents.length, 0);
  assert.equal(channel._nativeEventDrainActive, false);

  await closed;
  assert.deepEqual(
    received,
    Array.from({ length: count * 3 }, (_, i) => i),
  );
});

test("peer failure does not drop messages still queued behind the channel announcement", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const incoming = fakeNativeDataChannel();
  const id = incoming.bindingId;
  peer._native = { isDataChannelPending: () => true, close() {} };
  const messages = Array.from({ length: 2000 }, (_, i) => String(i));
  peer._handleNativeMessages(new Uint32Array(messages.length).fill(id), messages);
  peer._handleNativeEvent({
    target: "peerconnection",
    type: "datachannel",
    channel: incoming,
    channelId: id,
    channelReadyState: "open",
  });
  const { channel } = await waitFor(peer, "datachannel");
  const received = [];
  const closed = waitFor(channel, "close");
  channel.onmessage = ({ data }) => {
    received.push(data);
    if (received.length > 1) return;
    peer._handleNativeEvent({
      target: "peerconnection",
      type: "connectionstatechange",
      state: "failed",
    });
  };
  await closed;
  assert.deepEqual(received, messages);
});

test("peer close discards pending and late native message batches", (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channel = openForDelivery(pc, "close-during-batch");
  const id = channel._native.bindingId;
  const unknownId = id + 1;
  const native = pc._native;
  pc._native = {
    isDataChannelPending: (binding) => binding === unknownId,
    close: () => native.close(),
  };
  pc._handleNativeMessages(Uint32Array.of(unknownId), ["before announcement"]);
  assert.equal(pc._pendingNativeDataChannelEvents.size, 1);
  channel.onmessage = () => pc.close();
  pc._handleNativeMessages(Uint32Array.of(id, id, unknownId, unknownId), [
    "close",
    "late",
    "late",
    "late",
  ]);
  assert.equal(pc._pendingNativeDataChannelEvents.size, 0);
});

for (const timing of ["synchronous", "microtask"]) {
  test(`${timing} handler replacement preserves FIFO across native and queued delivery`, async (t) => {
    const pc = new RTCPeerConnection();
    t.after(() => pc.close());
    const vm = require("node:vm");
    const handlers = [
      (fn) => fn,
      (fn) => fn.bind(null),
      (fn) => vm.runInNewContext("(fn) => (event) => fn(event)")(fn),
      (fn) => (event) => {
        // A comment containing [native code] must not affect handler replacement.
        fn(event);
      },
    ];
    for (const wrap of handlers) {
      const channel = openForDelivery(pc, "replace");
      const seen = [];
      const done = new Promise((resolve) => {
        channel.onmessage = wrap(({ data }) => {
          seen.push(["initial", data]);
          function replace() {
            channel.onmessage = ({ data }) => {
              seen.push(["replacement", data]);
              if (data === "D") resolve();
            };
          }
          if (timing === "synchronous") replace();
          else queueMicrotask(replace);
        });
      });
      const batch = ["A", "B", "C"].map((data) => ({ binary: false, data }));
      if (!channel._dispatchNativeMessageBatch(batch)) channel._queueMessageEvents(batch);
      channel._queueMessageEvents([{ binary: false, data: "D" }]);
      await done;
      assert.deepEqual(seen, [
        ["initial", "A"],
        ["replacement", "B"],
        ["replacement", "C"],
        ["replacement", "D"],
      ]);
    }
  });
}

for (const defer of [
  process.nextTick,
  (fn) => Promise.resolve().then(() => Promise.resolve().then(fn)),
]) {
  const timing = defer === process.nextTick ? "nextTick" : "nested promise";
  test(`queued delivery observes ${timing} handler replacement and peer close`, async (t) => {
    const pc = new RTCPeerConnection();
    t.after(() => pc.close());
    const channel = openForDelivery(pc, "deferred");
    const received = [];
    const closed = waitFor(channel, "close");
    channel.onmessage = ({ data }) => {
      received.push(["original", data]);
      defer(() => {
        channel.onmessage = ({ data }) => {
          received.push(["replacement", data]);
          defer(() => pc.close());
        };
      });
    };
    channel._queueMessageEvents(
      Array.from({ length: 32 }, (_, i) => ({ data: String(i), binary: false })),
    );
    await closed;
    await new Promise(setImmediate);
    assert.deepEqual(received, [
      ["original", "0"],
      ["replacement", "1"],
    ]);
  });
}

test("a new channel can reuse a stream before its previous channel finishes closing", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  peer._native = { isDataChannelPending: () => true, close() {} };
  const announce = (native) =>
    peer._handleNativeEvent({
      target: "peerconnection",
      type: "datachannel",
      channel: native,
      channelId: native.bindingId,
      channelReadyState: "open",
    });
  const previous = fakeNativeDataChannel();
  const replacement = { ...fakeNativeDataChannel(), bindingId: previous.bindingId + 1 };
  let announced = waitFor(peer, "datachannel");
  announce(previous);
  const { channel: oldChannel } = await announced;
  const oldClosed = waitFor(oldChannel, "close");

  // The remote peer closes the channel and opens another on the same stream.
  previous.close();
  peer._handleNativeEvent({
    target: "datachannel",
    type: "close",
    channelId: previous.bindingId,
  });
  announced = waitFor(peer, "datachannel");
  announce(replacement);
  assert.equal(oldChannel.readyState, "open");
  const { channel } = await announced;
  const message = waitFor(channel, "message");
  peer._handleNativeMessages(Uint32Array.of(replacement.bindingId), ["current"]);

  assert.equal((await message).data, "current");
  await oldClosed;
  assert.equal(replacement.isClosed, false);
  assert.equal(channel.readyState, "open");
  assert.equal(channel.id, previous.id);
  assert.equal(peer._usedDataChannelIds.get(previous.id), channel);
});

test("busy channels take turns without reordering messages or starving a new channel", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channels = Array.from({ length: 5 }, (_, i) => openForDelivery(pc, String(i)));
  const received = [];
  const messages = Array.from({ length: 12 }, (_, i) => ({ data: String(i), binary: false }));
  const done = new Promise((resolve) => {
    for (const [index, channel] of channels.entries()) {
      channel.onmessage = ({ data }) => {
        received.push([index, Number(data)]);
        if (received.length === 1) channels[4]._queueMessageEvent({ data: "0", binary: false });
        if (received.length === 49) resolve();
      };
    }
  });
  for (const channel of channels.slice(0, 4))
    channel._queueMessageEvents(messages.map((event) => ({ ...event })));
  await done;
  assert.deepEqual(received[4], [4, 0]);
  assert.deepEqual(
    received.filter(([i]) => i !== 4),
    messages.flatMap((_, i) => [0, 1, 2, 3].map((channel) => [channel, i])),
  );
});

test("the peer shares its callback limit across busy channels", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  let received = 0;
  const channels = Array.from({ length: 12 }, (_, i) => openForDelivery(pc, String(i)));
  for (const channel of channels) {
    channel.onmessage = () => received++;
    channel._queueMessageEvents(
      Array.from({ length: 16 }, () => ({ data: "pending", binary: false })),
    );
  }
  await new Promise(setImmediate);
  assert.ok(received > 0 && received <= 8, `received ${received} messages before yielding`);
});

test("a slow handler yields the rest of its peer's delivery window", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channel = openForDelivery(pc, "slow");
  const received = [];
  const done = new Promise((resolve) => {
    channel.onmessage = ({ data }) => {
      received.push(data);
      if (data === "A") {
        // Hold the first callback past the cooperative deadline.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
      if (data === "C") resolve();
    };
  });
  channel._queueMessageEvents(["A", "B", "C"].map((data) => ({ data, binary: false })));
  await new Promise(setImmediate);
  assert.deepEqual(received, ["A"]);
  await done;
  assert.deepEqual(received, ["A", "B", "C"]);
});

test("a message listener can replace itself in a microtask before the next queued event", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const channel = openForDelivery(pc, "listener");
  const seen = [];
  const done = new Promise((resolve) => {
    function initial({ data }) {
      seen.push(["initial", data]);
      queueMicrotask(() => {
        channel.removeEventListener("message", initial);
        channel.addEventListener("message", ({ data }) => {
          seen.push(["replacement", data]);
          if (data === "C") resolve();
        });
      });
    }
    channel.addEventListener("message", initial);
  });
  channel._queueMessageEvents(["A", "B", "C"].map((data) => ({ binary: false, data })));
  await done;
  assert.deepEqual(seen, [
    ["initial", "A"],
    ["replacement", "B"],
    ["replacement", "C"],
  ]);
});

test("same-process peers receive open before messages sent from the datachannel event", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  answerer.ondatachannel = ({ channel }) => channel.send("greeting");
  const channel = offerer.createDataChannel("greeted");
  const received = [];
  channel.onopen = () => received.push("open");
  const greeted = waitFor(channel, "message").then(({ data }) => received.push(data));
  await exchangeOfferAnswer(offerer, answerer);
  await waitForOpen(channel);
  await greeted;
  while (!received.includes("open")) await waitFor(channel, "open");
  assert.deepEqual(received, ["open", "greeting"]);
});

for (const outcome of ["delivers its ICE events", "closes"]) {
  test(`messages wait for a deferred open event until the paired peer ${outcome}`, async (t) => {
    const peer = new RTCPeerConnection();
    const paired = new RTCPeerConnection();
    t.after(() => {
      peer.close();
      paired.close();
    });
    peer._pairedPeer = paired;
    paired._pairedPeer = peer;
    const native = fakeNativeDataChannel();
    const channel = RTCDataChannel._fromNative(peer, native, "connecting");
    const received = [];
    channel.onopen = () => received.push("open");
    channel.onmessage = ({ data }) => received.push(data);

    // Signaling queued an ICE event on the paired peer, which holds back this open event.
    paired._operationsPending = 1;
    paired._handleNativeEvent({
      target: "peerconnection",
      type: "icegatheringstatechange",
      state: "gathering",
    });
    paired._operationsPending = 0;
    peer._handleNativeEvent({
      target: "datachannel",
      type: "open",
      channelId: native.bindingId,
    });
    peer._handleNativeMessages(new Uint32Array(2).fill(native.bindingId), ["first", "second"]);
    if (outcome === "closes") paired.close();
    while (received.length < 3) await new Promise(setImmediate);
    assert.deepEqual(received, ["open", "first", "second"]);
  });
}

test("native message batches do not overtake queued messages", async (t) => {
  const peerConnection = new RTCPeerConnection();
  t.after(() => closeAllAndWait(peerConnection));
  const channel = openForDelivery(peerConnection, "queued-before-native-batch");
  const queuedEvents = ["message 0", "message 1"].map((data) => ({
    type: "message",
    binary: false,
    data,
  }));
  const nativeBatch = ["message 2", "message 3"].map((data) => ({
    type: "message",
    binary: false,
    data,
  }));
  const received = [];
  const done = new Promise((resolve) => {
    channel.onmessage = (event) => {
      received.push(event.data);
      if (received.length === queuedEvents.length + nativeBatch.length) resolve();
    };
  });

  channel._queueMessageEvents(queuedEvents);
  if (!channel._dispatchNativeMessageBatch(nativeBatch)) {
    channel._queueMessageEvents(nativeBatch);
  }
  await done;

  assert.deepEqual(
    received,
    [...queuedEvents, ...nativeBatch].map((event) => event.data),
  );
});

test("paired delivery yields after bufferedamountlow before delivering the triggering message", async (t) => {
  const senderPeer = new RTCPeerConnection();
  const receiverPeer = new RTCPeerConnection();
  t.after(() => closeAll(senderPeer, receiverPeer));
  for (const batch of [false, true]) {
    const sender = senderPeer.createDataChannel("sender");
    const receiver = receiverPeer.createDataChannel("receiver");
    sender._readyState = "open";
    receiver._readyState = "open";
    sender._pairedChannel = receiver;
    receiver._pairedChannel = sender;
    sender._bufferedAmount = 10;
    sender._pendingBufferedAmountDecrease = 10;
    sender._pendingPairedDeliveryBytes = 10;
    sender.bufferedAmountLowThreshold = 5;
    const low = waitFor(sender, "bufferedamountlow");
    const events = ["hello", "world"].map((data) => ({ binary: false, data }));
    if (batch) {
      receiver.onmessage = () => {};
      assert.equal(receiver._dispatchNativeMessageBatch(events), true);
    } else {
      receiver._queueMessageEvents(events);
    }
    await low;
    assert.deepEqual(await collectMessages(receiver, 2), ["hello", "world"]);
    assert.equal(sender.bufferedAmount, 0);
    assert.equal(sender._pendingPairedDeliveryBytes, 0);
  }
});

test("message listener added during onmessage receives later burst messages", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => closeAllAndWait(offerer, answerer));
  const local = offerer.createDataChannel("listener-burst");
  const remotePromise = waitFor(answerer, "datachannel");
  const messages = Array.from({ length: 20 }, (_, index) => `message ${index}`);
  const handlerMessages = [];
  const listenerMessages = [];

  await exchangeOfferAnswer(offerer, answerer);
  const { channel: remote } = await remotePromise;
  await Promise.all([waitForOpen(local), waitForOpen(remote)]);

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${messages.length} burst messages`)),
      10000,
    );
    remote.onmessage = (event) => {
      if (handlerMessages.length === 0) {
        remote.addEventListener("message", (listenerEvent) => {
          listenerMessages.push(listenerEvent.data);
        });
      }
      handlerMessages.push(event.data);
      if (handlerMessages.length === messages.length) {
        clearTimeout(timer);
        resolve();
      }
    };
  });

  for (const message of messages) local.send(message);
  await done;

  assert.deepEqual(handlerMessages, messages);
  assert.deepEqual(listenerMessages, messages.slice(1));

  offerer.close();
  answerer.close();
});

test("messages that arrive before a late consumer attaches are delivered in order", async (t) => {
  const { Worker } = require("node:worker_threads");
  const expected = 20;
  const worker = new Worker(path.join(__dirname, "fixtures", "late-consumer.js"), {
    workerData: { consumerDelayMs: 300, expected },
  });
  const pc = new RTCPeerConnection();
  t.after(async () => {
    pc.close();
    await worker.terminate();
  });
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) worker.postMessage({ candidate: candidate.toJSON() });
  };
  const channel = pc.createDataChannel("late");
  const sent = Array.from({ length: expected }, (_, index) => `message ${index}`);
  channel.onopen = () => {
    for (const message of sent) channel.send(message);
  };
  const received = new Promise((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", async (message) => {
      if (message.answer) await pc.setRemoteDescription(message.answer);
      else if (message.candidate) await pc.addIceCandidate(message.candidate).catch(() => {});
      else if (message.received) resolve(message.received);
    });
  });
  await pc.setLocalDescription();
  worker.postMessage({ offer: pc.localDescription.toJSON() });
  assert.deepEqual(await received, sent);
});

test("the process exits promptly after the last peer connection closes", () => {
  const script = `
    const { RTCPeerConnection } = require(${JSON.stringify(path.join(__dirname, ".."))});
    const { performance } = require("node:perf_hooks");
    let closedAt = 0;
    process.on("exit", () => console.log(Math.round(performance.now() - closedAt)));
    (async () => {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate);
      b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate);
      const got = new Promise((resolve) => {
        b.ondatachannel = ({ channel }) => { channel.onmessage = resolve; };
      });
      const channel = a.createDataChannel("exit");
      channel.onopen = () => channel.send("hi");
      await a.setLocalDescription();
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription();
      await a.setRemoteDescription(b.localDescription);
      await got;
      a.close();
      b.close();
      closedAt = performance.now();
    })();
  `;
  const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  // Teardown runs off the JavaScript thread; no timer should hold the process.
  assert.ok(Number(result.stdout.trim()) < 500, `exited ${result.stdout.trim()} ms after close`);
});

test("deferred bursts yield, preserve order and release unsent work on close", async (t) => {
  const pc = new RTCPeerConnection();
  t.after(() => pc.close());
  const native = fakeNativeDataChannel();
  const sent = [];
  native.sendBinary = (view) => sent.push(view.byteLength);
  native.sendString = (text) => sent.push(text);
  const ch = RTCDataChannel._fromNative(pc, native);
  ch.send(new Blob(["x"]));
  for (let i = 0; i < 4096; i++) ch.send(new Uint8Array(0));
  ch.send("last");
  const observed = await new Promise((resolve) => setImmediate(() => resolve(sent.length)));
  await ch._sendTail;
  assert.ok(observed < 4098);
  assert.deepEqual(sent, [1, ...Array(4096).fill(0), "last"]);
  ch.send(new Blob(["another"]));
  for (let i = 0; i < 4096; i++) ch.send("");
  pc.close();
  await ch._sendTail;
  assert.equal(ch._deferredSendCost, 0);
  assert.equal(ch._hasPendingSends(), false);
  assert.equal(sent.length, 4098);
});
