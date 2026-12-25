"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const { connectWorker } = require("./fixtures/event-order");

async function connect(t) {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const busy = peer.createDataChannel("busy");
  const remote = await connectWorker(peer);
  t.after(() => remote.worker.terminate());
  if (busy.readyState !== "open") await once(busy, "open");
  return { peer, busy, remote };
}

test("traffic on another channel does not make a new channel lose its first messages", async (t) => {
  const { peer, remote } = await connect(t);
  const received = [];
  let channel;
  remote.blockDuring("send");
  // Messages on the busy channel are still queued when this channel opens.
  remote.blockDuring("greet", () => {
    channel = peer.createDataChannel("new");
    channel.onmessage = ({ data }) => received.push(data);
  });
  if (channel.readyState !== "open") await once(channel, "open");
  remote.start("greet");
  while (received.at(-1) !== "greeting 4") await once(channel, "message");
  assert.deepEqual(received, ["greeting 1", "greeting 2", "greeting 3", "greeting 4"]);
});

test("a peer close does not overtake a new channel and its message", async (t) => {
  const { peer, remote } = await connect(t);
  const events = [];
  const closed = new Promise((resolve) => {
    peer.ondatachannel = ({ channel }) => {
      events.push(`datachannel ${channel.readyState}`);
      channel.onopen = () => events.push("open");
      channel.onmessage = ({ data }) => events.push(`${data} ${channel.readyState}`);
      channel.onclose = () => {
        events.push("close");
        resolve();
      };
    };
  });
  remote.blockDuring("openSendAndClose");
  await closed;
  assert.deepEqual(events, ["datachannel open", "open", "only open", "close"]);
});

test("a peer close does not overtake a message received during another delivery", async (t) => {
  const { busy, remote } = await connect(t);
  const received = [];
  busy.onmessage = ({ data }) => {
    received.push(data);
    // A batch delivers its first message inside the native callback.
    if (data === "first") remote.blockDuring("sendAndClose");
  };
  const closed = once(busy, "close");
  remote.blockDuring("send");
  await closed;
  assert.deepEqual(received, ["first", "second", "last"]);
});

test("a peer close ends every channel before the connection reports a failure", async (t) => {
  const peer = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  t.after(() => {
    peer.close();
    remote.close();
  });
  peer.onicecandidate = ({ candidate }) => candidate && remote.addIceCandidate(candidate);
  remote.onicecandidate = ({ candidate }) => candidate && peer.addIceCandidate(candidate);
  const channels = ["one", "two"].map((label) => peer.createDataChannel(label));
  const opened = Promise.all(channels.map((channel) => once(channel, "open")));
  await peer.setLocalDescription();
  await remote.setRemoteDescription(peer.localDescription);
  await remote.setLocalDescription();
  await peer.setRemoteDescription(remote.localDescription);
  await opened;

  const events = [];
  for (const channel of channels) {
    channel.onerror = ({ error }) => events.push(`${channel.label} ${error.errorDetail}`);
    channel.onclose = () => events.push(`${channel.label} close`);
  }
  const failed = new Promise((resolve) => {
    peer.onconnectionstatechange = () => {
      if (peer.connectionState !== "failed") return;
      events.push("failed");
      resolve();
    };
  });
  peer.onicecandidate = null; // A closed peer rejects candidates.
  remote.close();
  await failed;
  assert.equal(events.pop(), "failed");
  assert.deepEqual(events.sort(), [
    "one close",
    "one sctp-failure",
    "two close",
    "two sctp-failure",
  ]);
  assert.equal(peer.iceConnectionState, "disconnected");
  assert.equal(peer.sctp.transport.state, "closed");
});
