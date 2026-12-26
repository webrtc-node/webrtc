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
  sender.send("hello");
  const senderClosed = once(sender, "close");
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

  // About 260 channels with 60,000-character labels fill the 16 MiB window.
  let most = 0;
  const deadline = Date.now() + 30000;
  while (closed < 600) {
    assert.ok(Date.now() < deadline, `Only ${closed} channels closed`);
    most = Math.max(most, peer._pendingDataChannelEvents.length);
    await delay(5);
  }
  assert.ok(most > 100 && most < 300, `${most} channels waited for a listener`);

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
  await waitUntil(() => received === count, "Messages were lost");
  await exchangeMessages(control);
});

test("closed channels that a listener is about to see do not pause the peer", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  let seen = 0;
  peer.ondatachannel = () => seen++;
  // A busy event loop delivers a burst of channels together with their closes.
  const label = "n".repeat(60000);
  for (let channelId = 1; channelId <= 400; channelId++) {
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
    peer._handleNativeEvent({ target: "datachannel", type: "close", channelId });
  }
  assert.equal(peer._receiveWindow.paused, false);
  await waitUntil(() => seen === 400, "The listener missed channels");
  await waitUntil(() => peer._channels.size === 0, "The channels did not close");
});
