"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { addAbortListener, getEventListeners } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { inspect } = require("node:util");
const v8 = require("node:v8");
const vm = require("node:vm");
const webrtc = require("..");
const { SimpleEventTarget: EventTarget } = require("../dist/events");

test("global events can be dispatched on peers and channels", () => {
  for (const name of ["Event", "EventTarget", "MessageEvent"]) assert.equal(name in webrtc, false);
  const peer = new webrtc.RTCPeerConnection();
  try {
    const channel = peer.createDataChannel("events");
    const received = [];
    channel.onmessage = (event) => {
      assert.equal(event.target, channel);
      assert.equal(event.currentTarget, channel);
      received.push(event.data);
    };
    const message = new MessageEvent("message", { data: "global" });
    assert.equal(channel.dispatchEvent(message), true);
    assert.equal(channel.dispatchEvent(message), true);
    assert.equal(message.target, channel);
    assert.equal(message.currentTarget, null);
    assert.deepEqual(received, ["global", "global"]);
    peer.addEventListener("custom", (event) => event.preventDefault());
    assert.equal(peer.dispatchEvent(new Event("custom", { cancelable: true })), false);
    assert.equal(peer.dispatchEvent(new Event("custom")), true);
  } finally {
    peer.close();
  }
});

test("removing and readding a listener during dispatch defers it to the next event", () => {
  const target = new EventTarget();
  const calls = [];
  const removed = () => calls.push("removed");
  target.addEventListener(
    "test",
    () => {
      calls.push("first");
      target.removeEventListener("test", removed);
      target.addEventListener("test", removed);
    },
    { once: true },
  );
  target.addEventListener("test", removed);
  target.dispatchEvent(new Event("test"));
  assert.deepEqual(calls, ["first"]);
  target.dispatchEvent(new Event("test"));
  assert.deepEqual(calls, ["first", "removed"]);
});

test("listener identity and once removal include capture", () => {
  const target = new EventTarget();
  let calls = 0;
  const listener = () => calls++;
  target.addEventListener("test", listener);
  target.addEventListener("test", listener, { capture: false, once: true });
  target.addEventListener("test", listener, { capture: true, once: true });
  target.dispatchEvent(new Event("test"));
  assert.equal(calls, 2);
  target.dispatchEvent(new Event("test"));
  assert.equal(calls, 3);
  target.removeEventListener("test", listener, true);
  target.dispatchEvent(new Event("test"));
  assert.equal(calls, 4);
  target.removeEventListener("test", listener, { capture: false });
  target.dispatchEvent(new Event("test"));
  assert.equal(calls, 4);
});

test("event targets reset between dispatches and active events cannot be redispatched", () => {
  const first = new EventTarget();
  const second = new EventTarget();
  const event = new Event("test", { cancelable: true });
  first.addEventListener("test", (received) => {
    assert.equal(received.target, first);
    assert.equal(received.currentTarget, first);
    assert.throws(() => second.dispatchEvent(received), { name: "InvalidStateError" });
    received.preventDefault();
  });
  assert.equal(first.dispatchEvent(event), false);
  assert.equal(event.target, first);
  assert.equal(event.currentTarget, null);
  second.addEventListener("test", (received) => {
    assert.equal(received.target, second);
    assert.equal(received.currentTarget, second);
  });
  assert.equal(second.dispatchEvent(event), false);
  assert.equal(event.target, second);
  assert.equal(event.currentTarget, null);
});

test("listeners validate callback types and preserve callback receivers", () => {
  const target = new EventTarget();
  for (const callback of [1, false, "listener", Symbol("listener")]) {
    assert.throws(() => target.addEventListener("test", callback), TypeError);
  }
  target.addEventListener("test", null);
  target.addEventListener("test", undefined);
  const receivers = [];
  target.addEventListener("test", function () {
    receivers.push(this);
  });
  const object = {
    handleEvent() {
      receivers.push(this);
    },
  };
  target.addEventListener("test", object);
  target.dispatchEvent(new Event("test"));
  assert.deepEqual(receivers, [target, object]);
});

function runWithUncaughtExceptions(script) {
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const assert = require('node:assert/strict');
    const { setTimeout: delay } = require('node:timers/promises');
    const { RTCPeerConnection } = require(${JSON.stringify(path.resolve(__dirname, ".."))});
    const { SimpleEventTarget: EventTarget } = require(${JSON.stringify(path.resolve(__dirname, "../dist/events"))});
    const reported = [];
    process.on('uncaughtException', error => reported.push(error));
    (async () => { ${script} })().catch(error => { console.error(error); process.exitCode = 1; });
  `,
    ],
    { encoding: "utf8", timeout: 30000, windowsHide: true },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.signal, null);
  assert.equal(child.stderr, "");
}

test("listener errors are reported asynchronously after peer close finishes all cleanup", () => {
  runWithUncaughtExceptions(`
    const pc = new RTCPeerConnection();
    const first = pc.createDataChannel('first');
    const second = pc.createDataChannel('second');
    const errors = [new Error('listener'), new Error('handler')];
    const closed = [];
    // W3C close() changes signaling, ICE, and connection states without events.
    const stateEvent = new Error('close() fired a state-change event');
    pc.onsignalingstatechange = () => { throw stateEvent; };
    pc.oniceconnectionstatechange = () => { throw stateEvent; };
    pc.onconnectionstatechange = () => { throw stateEvent; };
    first.addEventListener('close', () => { throw errors[0]; });
    first.addEventListener('close', () => closed.push('first'));
    first.onclose = () => { throw errors[1]; };
    second.onclose = () => closed.push('second');
    assert.doesNotThrow(() => pc.close());
    assert.equal(first.readyState, 'closed');
    assert.equal(second.readyState, 'closed');
    assert.equal(pc.signalingState, 'closed');
    assert.deepEqual(closed, ['first', 'second']);
    assert.deepEqual(reported, []);
    pc.close();
    await delay(30);
    assert.deepEqual(reported, [errors[0], errors[1]]);
  `);
});

test("throwing message handlers preserve the remainder of direct and queued native batches", () => {
  runWithUncaughtExceptions(`
    const pc = new RTCPeerConnection();
    const errors = [];
    for (const mode of ['direct', 'queued', 'listeners']) {
      const channel = pc.createDataChannel(mode);
      channel._readyState = 'open';
      const received = [];
      const dispatched = [];
      const failure = new Error(mode);
      errors.push(failure);
      channel.onmessage = event => {
        assert.equal(event.target, channel);
        assert.equal(event.currentTarget, channel);
        assert.throws(() => channel.dispatchEvent(event), { name: 'InvalidStateError' });
        received.push(event.data);
        dispatched.push(event);
        if (event.data === 'first') throw failure;
      };
      if (mode === 'listeners') channel.addEventListener('message', () => {});
      const events = ['first', 'second', 'third'].map(data => ({ binary: false, data }));
      if (mode === 'direct') assert.equal(channel._dispatchNativeMessageBatch(events), true);
      else channel._queueMessageEvents(events);
      await delay(30);
      assert.deepEqual(received, ['first', 'second', 'third']);
      assert.ok(dispatched.every(event => event.currentTarget === null));
    }
    pc.close();
    assert.deepEqual(reported, errors);
  `);
});

test("errors reading or invoking an object listener are reported and do not stop dispatch", () => {
  runWithUncaughtExceptions(`
    const target = new EventTarget();
    const failure = new Error('handleEvent getter');
    target.addEventListener('test', { get handleEvent() { throw failure; } });
    target.addEventListener('test', {});
    let delivered = false;
    target.addEventListener('test', () => { delivered = true; });
    assert.equal(target.dispatchEvent(new Event('test')), true);
    assert.equal(delivered, true);
    assert.deepEqual(reported, []);
    await delay(30);
    assert.equal(reported.length, 2);
    assert.equal(reported[0], failure);
    assert.ok(reported[1] instanceof TypeError);
  `);
});

test("interfaces name themselves in Object.prototype.toString", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const tag = (value) => Object.prototype.toString.call(value);
  assert.equal(tag(peer), "[object RTCPeerConnection]");
  assert.equal(tag(peer.createDataChannel("tag")), "[object RTCDataChannel]");
  assert.equal(
    tag(new webrtc.RTCSessionDescription({ type: "offer", sdp: "" })),
    "[object RTCSessionDescription]",
  );
});

test("event handler attributes ignore values that are not objects", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const channel = peer.createDataChannel("handlers");
  const handler = () => {};
  for (const [target, name] of [
    [peer, "onicecandidate"],
    [channel, "onopen"],
  ]) {
    target[name] = handler;
    assert.equal(target[name], handler);
    for (const value of [5, "handler", true, undefined]) {
      target[name] = value;
      assert.equal(target[name], null);
    }
  }
});

test("event handler attributes belong to one object and keep it in fast mode", (t) => {
  v8.setFlagsFromString("--allow-natives-syntax");
  const hasFastProperties = vm.runInThisContext("(object) => %HasFastProperties(object)");
  const peers = [new webrtc.RTCPeerConnection(), new webrtc.RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const channels = peers.map((peer) => peer.createDataChannel("handlers"));
  for (const [first, second, names] of [
    [
      ...peers,
      [
        "onconnectionstatechange",
        "ondatachannel",
        "onicecandidate",
        "onicecandidateerror",
        "oniceconnectionstatechange",
        "onicegatheringstatechange",
        "onnegotiationneeded",
        "onsignalingstatechange",
      ],
    ],
    [...channels, ["onclose", "onclosing", "onerror", "onmessage", "onopen"]],
  ]) {
    for (const name of names) {
      const handler = () => {};
      assert.equal(first[name], null, name);
      first[name] = handler;
      assert.equal(first[name], handler, name);
      assert.equal(second[name], null, name);
      first[name] = null;
    }
    assert.equal(hasFastProperties(first), true);
    assert.equal(hasFastProperties(second), true);
  }
});

// Chrome and Firefox give the same results for the next two tests.
test("event handler attributes keep their place among the listeners", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const channel = peer.createDataChannel("order");
  const calls = [];
  const record = (name) => () => calls.push(name);
  const dispatch = (type) => {
    channel.dispatchEvent(new Event(type));
    return calls.splice(0).join(" ");
  };
  for (const type of ["close", "message"]) {
    channel[`on${type}`] = record("first");
    channel.addEventListener(type, record("listener"));
    assert.equal(dispatch(type), "first listener");
    channel[`on${type}`] = record("replaced");
    assert.equal(dispatch(type), "replaced listener");
    channel[`on${type}`] = null;
    channel[`on${type}`] = record("again");
    assert.equal(dispatch(type), "listener again");
  }

  channel.addEventListener("open", () => {
    channel.onopen = record("new");
  });
  assert.equal(dispatch("open"), "");
  assert.equal(dispatch("open"), "new");
  channel.addEventListener("closing", () => {
    channel.onclosing = null;
  });
  channel.onclosing = record("removed");
  assert.equal(dispatch("closing"), "");
});

test("stopImmediatePropagation() skips the remaining listeners", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const calls = [];
  const stop = (event) => {
    event.stopPropagation();
    calls.push(event.composedPath()[0] === peer);
    event.stopImmediatePropagation();
  };
  peer.addEventListener("icecandidate", stop);
  peer.addEventListener("icecandidate", () => calls.push("listener"));
  peer.onicecandidate = () => calls.push("handler");
  const event = new webrtc.RTCPeerConnectionIceEvent("icecandidate");
  peer.dispatchEvent(event);
  assert.deepEqual(calls.splice(0), [true]);
  assert.deepEqual(event.composedPath(), []);

  peer.removeEventListener("icecandidate", stop);
  peer.dispatchEvent(event);
  assert.deepEqual(calls.splice(0), ["listener", "handler"]);
  event.stopImmediatePropagation();
  peer.dispatchEvent(event);
  assert.deepEqual(calls.splice(0), []);
  peer.dispatchEvent(event);
  assert.deepEqual(calls.splice(0), ["listener", "handler"]);
});

test("stopImmediatePropagation() also works with a global Event", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const calls = [];
  const stop = (event) => {
    calls.push("first");
    event.stopImmediatePropagation();
  };
  peer.addEventListener("icecandidate", (event) => event.stopPropagation());
  peer.addEventListener("icecandidate", stop);
  peer.addEventListener("icecandidate", () => calls.push("listener"));
  peer.onicecandidate = () => calls.push("handler");
  const event = new Event("icecandidate");
  peer.dispatchEvent(event);
  assert.deepEqual(calls.splice(0), ["first"]);
  assert.equal(Object.hasOwn(event, "stopImmediatePropagation"), false);

  peer.removeEventListener("icecandidate", stop);
  peer.dispatchEvent(event);
  assert.deepEqual(calls, ["listener", "handler"]);
});

test("no handler runs after a listener that stopped the event", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const calls = [];
  peer.addEventListener("icecandidate", (event) => event.stopImmediatePropagation());
  peer.onicecandidate = () => calls.push("handler");
  peer.addEventListener("icecandidate", () => calls.push("listener"));
  peer.dispatchEvent(new webrtc.RTCPeerConnectionIceEvent("icecandidate"));
  assert.deepEqual(calls, []);
});

test("an abort signal keeps a listener that was added again without it", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const controller = new AbortController();
  let calls = 0;
  const listener = () => {
    calls += 1;
  };
  peer.addEventListener("icecandidate", listener, { signal: controller.signal });
  peer.removeEventListener("icecandidate", listener);
  peer.addEventListener("icecandidate", listener);
  controller.abort();
  peer.dispatchEvent(new webrtc.RTCPeerConnectionIceEvent("icecandidate"));
  assert.equal(calls, 1);
});

test("an abort signal does not keep its targets in memory", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const { signal } = new AbortController();
  const targets = Array.from({ length: 20 }, () => {
    const peer = new webrtc.RTCPeerConnection();
    peer.addEventListener("icecandidate", () => peer, { signal });
    peer.close();
    return new WeakRef(peer);
  });
  const deadline = Date.now() + 5000;
  while (targets.some((target) => target.deref()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
  assert.equal(targets.filter((target) => target.deref()).length, 0);
  assert.equal(signal.aborted, false);
});

test("removed listeners leave nothing on their abort signal", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const { signal } = new AbortController();
  const subscriptions = () => getEventListeners(signal, "abort").length;
  const target = new EventTarget();
  const listener = () => {};
  for (let index = 0; index < 10; index++) {
    target.addEventListener("event", listener, { signal });
    target.addEventListener("event", listener, { signal });
    assert.equal(subscriptions(), 1);
    target.removeEventListener("event", listener);
    assert.equal(subscriptions(), 0);
    target.addEventListener("event", listener, { signal, once: true });
    target.dispatchEvent({ type: "event" });
    assert.equal(subscriptions(), 0);
  }

  (() => {
    new EventTarget().addEventListener("event", listener, { signal });
  })();
  assert.equal(subscriptions(), 1);
  for (let attempt = 0; attempt < 50 && subscriptions(); attempt++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(subscriptions(), 0);
});

test("an abort listener cannot keep another listener active", {
  skip: !addAbortListener && "Node.js before 20.5 cannot do this",
}, () => {
  const controller = new AbortController();
  const target = new EventTarget();
  let calls = 0;
  controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
  target.addEventListener("event", () => calls++, { signal: controller.signal });
  controller.abort();
  target.dispatchEvent({ type: "event" });
  assert.equal(calls, 0);
});

test("an abort signal removes event listeners", () => {
  const target = new EventTarget();
  const controller = new AbortController();
  const { signal } = controller;
  const calls = [];
  target.addEventListener("event", () => controller.abort());
  target.addEventListener("event", () => calls.push("aborted"), { signal });
  target.addEventListener("event", () => calls.push("kept"));
  target.dispatchEvent(new Event("event"));
  target.addEventListener("event", () => calls.push("late"), { signal });
  target.dispatchEvent(new Event("event"));
  assert.deepEqual(calls, ["kept", "kept"]);
  for (const value of [null, {}]) {
    assert.throws(() => target.addEventListener("event", () => {}, { signal: value }), TypeError);
  }
});

test("interfaces extend the global ones", (t) => {
  const peer = new webrtc.RTCPeerConnection();
  t.after(() => peer.close());
  const channel = peer.createDataChannel("interfaces");
  const { transport } = peer.sctp ?? {};
  for (const target of [peer, channel, transport]) {
    if (target) assert.ok(target instanceof globalThis.EventTarget);
  }
  const error = new webrtc.RTCError({ errorDetail: "data-channel-failure" }, "message");
  assert.ok(error instanceof DOMException && error instanceof Error);
  assert.equal(String(error), "OperationError: message");
  const event = new webrtc.RTCErrorEvent("error", { error });
  assert.ok(event instanceof Event);
  // Members that only the global class has don't throw.
  for (const key in Event.prototype) event[key];
  assert.match(inspect(event), /RTCErrorEvent \{[\s\S]*data-channel-failure/);
  assert.match(inspect(channel), /RTCDataChannel \{/);

  assert.ok("onopen" in webrtc.RTCDataChannel.prototype);
  assert.ok("ondatachannel" in webrtc.RTCPeerConnection.prototype);
  const members = [];
  for (const key in webrtc.RTCDataChannel.prototype) members.push(key);
  for (const key of ["label", "send", "onbufferedamountlow"]) assert.ok(members.includes(key), key);
});

test("an abort during option conversion prevents registration", () => {
  for (const key of ["once", "capture"]) {
    const target = new EventTarget();
    const controller = new AbortController();
    let calls = 0;
    target.addEventListener("test", () => calls++, {
      signal: controller.signal,
      get [key]() {
        controller.abort();
        return false;
      },
    });
    target.dispatchEvent(new Event("test"));
    assert.equal(calls, 0);
    assert.equal(target._hasEventConsumer("test"), false);
  }
});
