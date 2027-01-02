"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  negotiated,
  opened,
} = require("./fixtures/peers.js");

async function waitUntil(condition, message) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

async function openChannel(peer, label) {
  const channel = peer.createDataChannel(label);
  await opened([channel]);
  return channel;
}

async function connect(t) {
  const peers = connectedPeers(t);
  const control = negotiated(peers);
  await exchange(...peers);
  await opened(control);
  return { peers, control };
}

test("a late listener does not see channels that opened and closed before it", async (t) => {
  const { peers, control } = await connect(t);
  const [local, remote] = peers;
  for (let i = 0; i < 20; i++) {
    const channel = await openChannel(local, `closed ${i}`);
    const closed = once(channel, "close");
    channel.close();
    await closed;
  }
  await openChannel(local, "open");
  await exchangeMessages(control);
  // Only the control channel and the open one are left.
  await waitUntil(() => remote._channels.size === 2, "The closed channels were kept");

  const seen = [];
  remote.ondatachannel = ({ channel }) => seen.push([channel.label, channel.readyState]);
  await waitUntil(() => seen.length > 0, "The open channel was not announced");
  await delay(50);
  assert.deepEqual(seen, [["open", "open"]]);
});

test("a late listener receives the message of a channel that has closed", async (t) => {
  const { peers, control } = await connect(t);
  const [local, remote] = peers;
  const sender = await openChannel(local, "closed with a message");
  // The sender must not wait for a delivery that needs a listener.
  await waitUntil(() => remote._channels.size === 2, "The channel did not arrive");
  sender.send("hello");
  const senderClosed = once(sender, "close", { signal: AbortSignal.timeout(10000) });
  sender.close();
  await senderClosed;
  await exchangeMessages(control);

  const events = [];
  remote.ondatachannel = ({ channel }) => {
    events.push(channel.label);
    channel.onmessage = ({ data }) => events.push(data);
    channel.onclose = () => events.push("close");
  };
  await waitUntil(() => events.includes("close"), "The channel did not close");
  assert.deepEqual(events, ["closed with a message", "hello", "close"]);
});

test("a flood of unclaimed channels is bounded and does not block other channels", async (t) => {
  const child = fork(path.join(__dirname, "fixtures", "unclaimed-channels.js"), {
    windowsHide: true,
  });
  const peer = new RTCPeerConnection();
  t.after(() => {
    peer.close();
    child.kill("SIGKILL");
  });
  const own = peer.createDataChannel("own", { negotiated: true, id: 0 });
  let closed = 0;
  child.on("message", async (message) => {
    if (message.offer) {
      await peer.setRemoteDescription(message.offer);
      await peer.setLocalDescription();
    } else {
      closed = message.closed;
    }
  });
  peer.onicegatheringstatechange = () => {
    if (peer.iceGatheringState === "complete") child.send(peer.localDescription.toJSON());
  };

  // About 260 channels with 60,000-character labels fill the 16 MiB window. Channels
  // whose close is still on the way are not counted: their number depends on the machine.
  let most = 0;
  const deadline = Date.now() + 30000;
  while (closed < 600) {
    assert.ok(Date.now() < deadline, `Only ${closed} channels closed`);
    most = Math.max(most, peer._closedUnclaimedChannels.size);
    await delay(5);
  }
  assert.ok(most > 100 && most < 300, `${most} closed channels waited for a listener`);

  const echoed = once(own, "message", { signal: AbortSignal.timeout(10000) });
  own.send("ping");
  assert.equal((await echoed)[0].data, "ping");

  // The most recent channels are still there for a late listener.
  const seen = [];
  peer.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => seen.push(data);
  };
  await waitUntil(() => seen.length > 50, "The late listener got no messages");
});

test("open channels keep their messages until a listener is added", async (t) => {
  const { peers, control } = await connect(t);
  const [local, remote] = peers;
  const sender = await openChannel(local, "open");
  const payload = Buffer.alloc(64 * 1024);
  const count = 320;
  for (let i = 0; i < count; i++) sender.send(payload);
  // 20 MiB does not fit, so the peer is paused with the rest still on the way.
  await waitUntil(() => remote._receiveWindow.paused, "The peer was not paused");
  let received = 0;
  remote.ondatachannel = ({ channel }) => {
    channel.onmessage = () => received++;
  };
  // Resending a lost burst can take seconds, so this only fails when delivery stops.
  while (received < count) {
    const before = received;
    await waitUntil(() => received > before, `Delivery stopped after ${before} messages`);
  }
  await exchangeMessages(control);
});

// The sender can't drain while the receiver is paused, so delivery must not wait for that.
test("a late listener gets more than the transport can buffer", { timeout: 30_000 }, async (t) => {
  const { peers } = await connect(t);
  const [local, remote] = peers;
  const sender = await openChannel(local, "open");
  const payload = Buffer.alloc(64 * 1024);
  const count = 640;
  for (let i = 0; i < count; i++) sender.send(payload);
  await waitUntil(() => remote._receiveWindow.paused, "The peer was not paused");
  let received = 0;
  remote.ondatachannel = ({ channel }) => {
    channel.onmessage = () => received++;
  };
  await waitUntil(() => received === count, "Delivery stopped");
});

function announce(peer, channelId, label = "") {
  peer._handleNativeEvent({
    target: "peerconnection",
    type: "datachannel",
    channelId,
    channel: {
      bindingId: channelId,
      id: channelId,
      label,
      protocol: label,
      negotiated: false,
      isOpen: false,
      isClosed: true,
      close() {},
    },
    channelReadyState: "open",
  });
}

function receive(peer, channelId, type, data) {
  peer._handleNativeEvent({ target: "datachannel", type, channelId, data, binary: false });
}

function unconnectedPeer(t) {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  return peer;
}

test("closed channels that a listener is about to see do not pause the peer", async (t) => {
  const peer = unconnectedPeer(t);
  let seen = 0;
  peer.ondatachannel = () => seen++;
  // A busy event loop delivers a burst of channels together with their closes.
  for (let id = 1; id <= 400; id++) {
    announce(peer, id, "n".repeat(60000));
    receive(peer, id, "close");
  }
  assert.equal(peer._receiveWindow.paused, false);
  await waitUntil(() => seen === 400, "The listener missed channels");
  await waitUntil(() => peer._channels.size === 0, "The channels did not close");
});

test("channels whose close arrives before their announcement are not kept", async (t) => {
  const peer = unconnectedPeer(t);
  // Native registers the callbacks of a channel before it announces the channel.
  peer._native = { isDataChannelPending: () => true, setReceivePaused() {}, close() {} };
  receive(peer, 1, "close");
  announce(peer, 1);
  receive(peer, 2, "message", "hello");
  receive(peer, 2, "close");
  announce(peer, 2);
  assert.deepEqual([...peer._channels.keys()], [2]);
  assert.ok(peer._receiveWindow.queuedCost > 4096, "The closed channel is not counted");

  const received = [];
  peer.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => received.push(data);
  };
  await waitUntil(() => peer._channels.size === 0, "The channel did not close");
  assert.deepEqual(received, ["hello"]);
  assert.equal(peer._receiveWindow.queuedCost, 0);
});

test("closed channels are not kept when their listener is removed before it runs", async (t) => {
  const peer = unconnectedPeer(t);
  peer.ondatachannel = () => assert.fail("The listener was removed");
  announce(peer, 1);
  receive(peer, 1, "close");
  announce(peer, 2);
  receive(peer, 2, "message", "hello");
  receive(peer, 2, "close");
  peer.ondatachannel = null;
  await waitUntil(() => peer._channels.size === 1, "The closed channel was kept");
  assert.ok(peer._receiveWindow.queuedCost > 4096, "The closed channel is not counted");

  const labels = [];
  peer.ondatachannel = ({ channel }) => {
    labels.push(channel.id);
    channel.onmessage = () => {};
  };
  await waitUntil(() => peer._channels.size === 0, "The channel did not close");
  assert.deepEqual(labels, [2]);
  assert.equal(peer._receiveWindow.queuedCost, 0);
});

test("removing a listener before it runs resumes a peer that closed channels paused", async (t) => {
  const { peers, control } = await connect(t);
  const [local, remote] = peers;
  const payload = Buffer.alloc(64 * 1024);
  const closed = await openChannel(local, "closed");
  await waitUntil(() => remote._channels.size === 2, "The channel did not arrive");
  for (let i = 0; i < 240; i++) closed.send(payload);
  const senderClosed = once(closed, "close", { signal: AbortSignal.timeout(10000) });
  closed.close();
  await senderClosed;
  await waitUntil(() => remote._closedUnclaimedChannels.size === 1, "The close did not arrive");

  // The messages of the open channel arrive while there is a listener.
  await openChannel(local, "open");
  await waitUntil(() => remote._channels.size === 3, "The open channel did not arrive");
  const open = [...remote._channels.values()].find(({ label }) => label === "open");
  remote.ondatachannel = () => assert.fail("The listener was removed");
  for (let i = 0; i < 32; i++) {
    receive(remote, open._native.bindingId, "message", "a".repeat(64 * 1024));
  }
  assert.equal(remote._receiveWindow.paused, true);
  remote.ondatachannel = null;

  await waitUntil(() => !remote._receiveWindow.paused, "The peer stayed paused");
  await exchangeMessages(control);
  let received = 0;
  remote.ondatachannel = ({ channel }) => {
    assert.equal(channel, open);
    channel.onmessage = () => received++;
  };
  await waitUntil(() => received === 32, "Messages of the open channel were lost");
});

test("a closed channel that waits for a listener does not reserve its id", async (t) => {
  const { peers, control } = await connect(t);
  const [local, remote] = peers;
  const old = await openChannel(local, "old");
  const { id } = old;
  await waitUntil(() => remote._channels.size === 2, "The channel did not arrive");
  old.send("hello");
  const senderClosed = once(old, "close", { signal: AbortSignal.timeout(10000) });
  old.close();
  await senderClosed;
  await waitUntil(() => remote._closedUnclaimedChannels.size === 1, "The close did not arrive");
  // The sender can only use the stream again once the remote peer has reset it too.
  await exchangeMessages(control);

  const next = negotiated(peers, id);
  await opened(next);
  await exchangeMessages(next);
  assert.throws(() => remote.createDataChannel("again", { negotiated: true, id }), {
    name: "OperationError",
  });

  const events = [];
  remote.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => events.push(data);
    channel.onclose = () => events.push("close");
  };
  await waitUntil(() => events.includes("close"), "The old channel did not close");
  assert.deepEqual(events, ["hello", "close"]);
  // The end of the old channel leaves the new one alone.
  await exchangeMessages(next);
  assert.throws(() => remote.createDataChannel("again", { negotiated: true, id }), {
    name: "OperationError",
  });
  await exchangeMessages(control);
});

test("dropping closed channels does not search the ones that wait", (t) => {
  const peer = unconnectedPeer(t);
  for (let id = 1; id <= 500; id++) announce(peer, id);
  const waiting = peer._pendingDataChannelEvents;
  for (const method of ["keys", "values", "entries", "forEach", Symbol.iterator]) {
    waiting[method] = () => assert.fail("All waiting channels were visited");
  }
  for (let id = 501; id <= 10500; id++) {
    announce(peer, id);
    receive(peer, id, "message", "hello");
    receive(peer, id, "close");
  }
  for (const method of ["keys", "values", "entries", "forEach", Symbol.iterator]) {
    delete waiting[method];
  }
  const ids = [...waiting.keys()].map((channel) => channel.id);
  assert.ok(ids.length < 5000, `${ids.length} channels wait`);
  assert.equal(peer._receiveWindow.paused, false);
  // The open channels and the newest closed ones are left.
  const closed = ids.slice(500);
  assert.equal(ids[499], 500);
  assert.deepEqual(
    closed,
    Array.from(closed, (_, index) => 10500 - closed.length + 1 + index),
  );
});
