"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");
const {
  connectedPeers,
  exchange,
  exchangeMessages,
  negotiated,
  opened,
} = require("./fixtures/peers");

const channelEvents = ["open", "closing", "error", "close"];

// The description as a peer without data channels would send it.
function rejecting({ type, sdp }) {
  return {
    type,
    sdp: sdp
      .replace(/^a=group:BUNDLE .*\r\n/m, "")
      .replace(/^m=application \d+ /m, "m=application 0 "),
  };
}

function record(target, types) {
  const events = [];
  for (const type of types) target.addEventListener(type, () => events.push(type));
  return events;
}

function assertTransportEnded(peer) {
  assert.deepEqual(
    [peer.signalingState, peer.connectionState, peer.iceConnectionState, peer.iceGatheringState],
    ["stable", "new", "new", "new"],
  );
  assert.equal(peer.sctp, null);
}

test("an answer that rejects data closes the channels of the first offer", async (t) => {
  const [caller, callee] = connectedPeers(t);
  const channel = caller.createDataChannel("rejected");
  const events = record(channel, channelEvents);
  let detail;
  channel.addEventListener("error", ({ error }) => {
    detail = error.errorDetail;
  });
  await caller.setLocalDescription();
  const { sctp } = caller;
  await callee.setRemoteDescription(caller.localDescription);
  await callee.setLocalDescription();
  await caller.setRemoteDescription(rejecting(callee.localDescription));

  assertTransportEnded(caller);
  assert.equal(channel.readyState, "closed");
  assert.deepEqual(events, ["closing", "error", "close"]);
  assert.equal(detail, "data-channel-failure");
  assert.equal(sctp.state, "closed");
  assert.equal(sctp.transport.state, "closed");
  assert.equal(sctp.transport.iceTransport.state, "closed");
  // Late candidates of the rejected transport have nowhere to go.
  await caller.addIceCandidate({
    candidate: "candidate:1 1 UDP 1 192.0.2.1 9 typ host",
    sdpMid: "0",
  });

  // The next channel can still connect, here to another peer.
  const next = new RTCPeerConnection();
  t.after(() => next.close());
  caller.addEventListener("icecandidate", ({ candidate }) => next.addIceCandidate(candidate));
  next.addEventListener("icecandidate", ({ candidate }) => caller.addIceCandidate(candidate));
  const channels = [
    caller.createDataChannel("next", { negotiated: true, id: 0 }),
    next.createDataChannel("next", { negotiated: true, id: 0 }),
  ];
  await exchange(caller, next);
  await opened(channels);
  await exchangeMessages(channels);
});

for (const side of ["answer", "offer"]) {
  test(`an ${side} that rejects data ends a connected transport`, async (t) => {
    const peers = connectedPeers(t);
    const [local, remote] = peers;
    const channels = negotiated(peers);
    await exchange(local, remote);
    await opened(channels);
    const events = record(channels[0], channelEvents);
    const states = record(local, [
      "signalingstatechange",
      "connectionstatechange",
      "iceconnectionstatechange",
      "icegatheringstatechange",
      "negotiationneeded",
    ]);

    if (side === "answer") {
      await local.setLocalDescription();
      await remote.setRemoteDescription(local.localDescription);
      await remote.setLocalDescription();
      states.length = 0;
      await local.setRemoteDescription(rejecting(remote.localDescription));
    } else {
      await remote.setLocalDescription();
      await local.setRemoteDescription(rejecting(remote.localDescription));
      assert.equal(local.sctp.state, "connected");
      assert.equal(channels[0].readyState, "open");
      states.length = 0;
      await local.setLocalDescription();
      assert.match(local.localDescription.sdp, /^m=application 0 /m);
    }
    assertTransportEnded(local);
    assert.equal(channels[0].readyState, "closed");
    assert.throws(() => channels[0].send("late"), { name: "InvalidStateError" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(events, ["closing", "error", "close"]);
    assert.deepEqual(states, [
      "signalingstatechange",
      "iceconnectionstatechange",
      "connectionstatechange",
      "icegatheringstatechange",
    ]);
    assertTransportEnded(local);
  });
}

test("a rejecting offer can be rolled back or replaced", async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const channels = negotiated(peers);
  await remote.setLocalDescription();
  // Without a transport, the channel waits for the next negotiation.
  await local.setRemoteDescription(rejecting(remote.localDescription));
  await local.setRemoteDescription(remote.localDescription);
  await local.setRemoteDescription(rejecting(remote.localDescription));
  await local.setLocalDescription();
  assert.equal(channels[0].readyState, "connecting");
  assert.equal(local.sctp, null);
  await local.setRemoteDescription(remote.localDescription);
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await opened(channels);

  await remote.setLocalDescription();
  await local.setRemoteDescription(rejecting(remote.localDescription));
  await local.setRemoteDescription({ type: "rollback" });
  await local.setRemoteDescription(remote.localDescription);
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await exchangeMessages(channels);
});

test("a rejected section stays rejected until another channel is created", async (t) => {
  const [caller, callee] = connectedPeers(t);
  caller.createDataChannel("rejected");
  await caller.setLocalDescription();
  await callee.setRemoteDescription(caller.localDescription);
  await callee.setLocalDescription();
  await caller.setRemoteDescription(rejecting(callee.localDescription));
  const offer = await caller.createOffer();
  assert.match(offer.sdp, /^m=application 0 /m);
  const needed = new Promise((resolve) =>
    caller.addEventListener("negotiationneeded", resolve, { once: true }),
  );
  caller.createDataChannel("next");
  await needed;
  assert.match((await caller.createOffer()).sdp, /^m=application 9 /m);
});

test("port zero in a bundle-only offer is not a rejection", async (t) => {
  const peers = connectedPeers(t);
  const [caller, callee] = peers;
  const channels = negotiated(peers);
  await caller.setLocalDescription();
  const { type, sdp } = caller.localDescription;
  await callee.setRemoteDescription({
    type,
    sdp: sdp.replace(/^m=application \d+ (.*\r\n)/m, "m=application 0 $1a=bundle-only\r\n"),
  });
  await callee.setLocalDescription();
  assert.match(callee.localDescription.sdp, /^m=application [1-9]/m);
  await caller.setRemoteDescription(callee.localDescription);
  await opened(channels);
});
