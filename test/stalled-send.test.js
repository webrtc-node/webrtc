"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");
const { createRelay, describe } = require("./fixtures/relay");

const MIB = 1024 * 1024;

test("a stalled network cannot make a channel queue more than 64 MiB", async (t) => {
  const relay = await createRelay(t);
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  const channel = caller.createDataChannel("stalled");
  let received = 0;
  callee.ondatachannel = ({ channel: remote }) => {
    remote.onmessage = () => received++;
  };
  await callee.setRemoteDescription(await describe(caller, relay.ports[1]));
  await caller.setRemoteDescription(await describe(callee, relay.ports[0]));
  await once(channel, "open");

  relay.connected = false;
  const chunk = new Uint8Array(MIB / 16);
  let accepted = 0;
  let failure;
  // The pauses let the send worker hand the messages over to SCTP.
  while (accepted < 80 * 16 && !failure) {
    try {
      channel.send(chunk);
      accepted++;
    } catch (error) {
      failure = error;
    }
    if (accepted % 32 === 0) await delay(1);
  }
  assert.equal(failure?.name, "OperationError", `accepted ${accepted / 16} MiB`);
  assert.ok(accepted > 60 * 16 && accepted <= 66 * 16, `accepted ${accepted / 16} MiB`);
  assert.equal(channel.readyState, "open");

  // Every accepted message arrives, and the capacity returns.
  relay.connected = true;
  const deadline = Date.now() + 40_000;
  while ((received < accepted || channel.bufferedAmount) && Date.now() < deadline) await delay(20);
  assert.equal(received, accepted);
  assert.equal(channel.bufferedAmount, 0);
  for (let index = 0; index < 32 * 16; index++) channel.send(chunk);
});

test("empty messages count towards the limit of a stalled channel", async (t) => {
  const relay = await createRelay(t);
  const caller = new RTCPeerConnection();
  const callee = new RTCPeerConnection();
  t.after(() => {
    caller.close();
    callee.close();
  });
  const channel = caller.createDataChannel("stalled");
  let received = 0;
  callee.ondatachannel = ({ channel: remote }) => {
    remote.onmessage = () => received++;
  };
  await callee.setRemoteDescription(await describe(caller, relay.ports[1]));
  await caller.setRemoteDescription(await describe(callee, relay.ports[0]));
  await once(channel, "open");

  relay.connected = false;
  const capacity = channel._native.availableSendBytes;
  const empty = ["", new Uint8Array(0), new ArrayBuffer(0)];
  const count = 100_000;
  for (let index = 0; index < count; index++) channel.send(empty[index % empty.length]);
  // The send worker hands everything over to SCTP, which takes some of the messages itself.
  while (channel._native.hasPendingSends) await delay(5);
  assert.equal(channel.bufferedAmount, 0);
  const charged = capacity - channel._native.availableSendBytes;
  assert.ok(charged > 0.7 * count * 64 && charged <= count * 64, `charged ${charged}`);

  relay.connected = true;
  const deadline = Date.now() + 40_000;
  while (received < count && Date.now() < deadline) await delay(20);
  assert.equal(received, count);
  assert.equal(channel._native.availableSendBytes, capacity);
});
