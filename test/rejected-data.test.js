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

function replacementPeer(t, local) {
  const next = new RTCPeerConnection();
  t.after(() => next.close());
  local.addEventListener("icecandidate", ({ candidate }) => {
    if (candidate) next.addIceCandidate(candidate).catch(() => {});
  });
  next.onicecandidate = ({ candidate }) => {
    if (candidate) local.addIceCandidate(candidate).catch(() => {});
  };
  return next;
}

async function rejectRenegotiation(local, remote) {
  await local.setLocalDescription();
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription();
  await local.setRemoteDescription(rejecting(remote.localDescription));
}

test("rejection preserves unannounced messages and drops empty channels", async (t) => {
  const [remote, local] = connectedPeers(t);
  const first = remote.createDataChannel("early");
  const empty = remote.createDataChannel("empty");
  await exchange(remote, local);
  await opened([first, empty]);
  first.send("hello");
  const pending = () => [...local._pendingDataChannelEvents.keys()];
  const deadline = Date.now() + 5000;
  while (!pending().some((c) => c._queuedNativeEvents.some((e) => e.type === "message"))) {
    assert.ok(Date.now() < deadline, "message did not reach the receiver");
    await new Promise(setImmediate);
  }
  await rejectRenegotiation(local, remote);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const events = [];
  local.ondatachannel = ({ channel }) => {
    events.push([channel.label, channel.readyState]);
    channel.onmessage = (e) => events.push(e.data);
    channel.onclosing = () => events.push("closing");
    channel.onerror = (e) => events.push(e.error.errorDetail);
    channel.onclose = () => events.push("close");
  };
  const end = Date.now() + 2000;
  while (!events.includes("close") && Date.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events, [
    ["early", "open"],
    "hello",
    "closing",
    "data-channel-failure",
    "close",
  ]);
  assert.equal(local._channels.size, 0);
  assert.equal(local._receiveWindow.queuedCost, 0);
});

test("rejection leaves a replacement channel created by statechange intact", async (t) => {
  const peers = connectedPeers(t);
  const [local, remote] = peers;
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  let retry;
  local.sctp.onstatechange = () => {
    retry = local.createDataChannel("retry", { negotiated: true, id: 4 });
  };
  await rejectRenegotiation(local, remote);
  assert.equal(retry.readyState, "connecting");
  const next = replacementPeer(t, local);
  const pair = [retry, next.createDataChannel("retry", { negotiated: true, id: 4 })];
  await exchange(local, next);
  await opened(pair);
  await exchangeMessages(pair);
});

for (const event of ["closing", "error", "close"]) {
  test(`rejection tolerates peer close from a channel's ${event} handler`, async (t) => {
    const peers = connectedPeers(t);
    const [local, remote] = peers;
    const channels = negotiated(peers);
    const more = negotiated(peers, 8);
    await exchange(...peers);
    await opened([...channels, ...more]);
    const events = record(more[0], channelEvents);
    channels[0].addEventListener(event, () => local.close());
    // Closing a peer can leave the signaling operation pending.
    await new Promise((resolve, reject) => {
      more[0].onclose = resolve;
      rejectRenegotiation(local, remote).catch(reject);
    });
    await new Promise(setImmediate);
    assert.deepEqual(events, ["close"]);
    assert.equal(more[0].readyState, "closed");
  });
}

test("rejection detaches old ICE getters from the next connection", async (t) => {
  const [local, remote] = connectedPeers(t);
  local.createDataChannel("first");
  await local.setLocalDescription();
  const ice = local.sctp.transport.iceTransport;
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription();
  await local.setRemoteDescription(rejecting(remote.localDescription));
  const snapshot = () => [
    ice.state,
    ice.role,
    ice.gatheringState,
    ice.getLocalParameters(),
    ice.getRemoteParameters(),
    ice.getLocalCandidates(),
    ice.getRemoteCandidates(),
  ];
  const retired = snapshot();
  const next = replacementPeer(t, local);
  const pair = negotiated([local, next], 4);
  await exchange(local, next);
  await opened(pair);
  assert.notEqual(ice, local.sctp.transport.iceTransport);
  assert.deepEqual(snapshot(), retired);
});
