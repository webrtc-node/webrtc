"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { RTCPeerConnection, nonstandard } = require("../");
const { udpPath } = require("./fixtures/udp-path");

const ufrag = (description) => /^a=ice-ufrag:(\S+)/m.exec(description.sdp)[1];
const candidates = (description) => description.sdp.match(/^a=candidate:.*$/gm) ?? [];

async function until(target, type, done) {
  while (!done())
    await new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));
}

async function gathered(peer) {
  const own = ufrag(peer.localDescription);
  await until(
    peer,
    "icegatheringstatechange",
    () =>
      peer.iceGatheringState === "complete" &&
      candidates(peer.localDescription).length > 0 &&
      /^a=end-of-candidates/m.test(peer.localDescription.sdp),
  );
  assert.equal(ufrag(peer.localDescription), own);
  return peer.localDescription;
}

function pair(t, configure = () => {}) {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  configure(a, b);
  t.after(() => {
    a.close();
    b.close();
  });
  const channel = a.createDataChannel("data", { negotiated: true, id: 0 });
  const remote = b.createDataChannel("data", { negotiated: true, id: 0 });
  return { a, b, channel, remote };
}

async function negotiate(a, b, path) {
  const route = path ? path.route : (_, description) => description.toJSON();
  await a.setLocalDescription();
  await b.setRemoteDescription(route(0, await gathered(a)));
  await b.setLocalDescription();
  await a.setRemoteDescription(route(1, await gathered(b)));
}

async function ping(from, to, text) {
  const received = once(to, "message");
  from.send(text);
  assert.equal((await received)[0].data, text);
}

const opened = (...channels) =>
  Promise.all(channels.map((c) => until(c, "open", () => c.readyState === "open")));

const selected = (peer) => peer.sctp.transport.iceTransport.getSelectedCandidatePair();

async function moved(peer) {
  const ice = peer.sctp.transport.iceTransport;
  const own = ufrag(peer.localDescription);
  await until(
    ice,
    "selectedcandidatepairchange",
    () => selected(peer)?.local.usernameFragment === own,
  );
  assert.equal(selected(peer).remote.usernameFragment, ufrag(peer.remoteDescription));
}

for (const offerer of ["the same peer", "the other peer"]) {
  test(`an ICE restart by ${offerer} moves the connection`, { timeout: 30_000 }, async (t) => {
    const { a, b, channel, remote } = pair(t);
    await negotiate(a, b);
    await opened(channel, remote);
    const states = [];
    for (const peer of [a, b])
      peer.addEventListener("connectionstatechange", () => states.push(peer.connectionState));
    const before = [ufrag(a.localDescription), ufrag(b.localDescription)];
    const [first, second] = offerer === "the same peer" ? [a, b] : [b, a];
    const gathering = [];
    first.addEventListener("icegatheringstatechange", () =>
      gathering.push(first.iceGatheringState),
    );

    first.restartIce();
    await negotiate(first, second);
    assert.notEqual(ufrag(a.localDescription), before[0]);
    assert.notEqual(ufrag(b.localDescription), before[1]);
    assert.deepEqual(gathering, ["gathering", "complete"]);
    await Promise.all([moved(a), moved(b)]);
    await ping(channel, remote, "one way");
    await ping(remote, channel, "and back");
    assert.deepEqual(states, []);
    assert.equal(channel.readyState, "open");
  });
}

test("an ICE restart recovers a connection whose path is gone", { timeout: 60_000 }, async (t) => {
  const { a, b, channel, remote } = pair(t);
  const first = await udpPath(t);
  await negotiate(a, b, first);
  await opened(channel, remote);

  first.cut = true;
  const peers = [a, b];
  await Promise.all(
    peers.map((peer) =>
      until(peer, "connectionstatechange", () => peer.connectionState === "disconnected"),
    ),
  );
  channel.send("sent while disconnected");
  const received = once(remote, "message");
  a.restartIce();
  await negotiate(a, b, await udpPath(t));
  await Promise.all(
    peers.map((peer) =>
      until(peer, "connectionstatechange", () => peer.connectionState === "connected"),
    ),
  );
  assert.equal((await received)[0].data, "sent while disconnected");
  await ping(remote, channel, "after restart");
});

for (const side of ["local", "remote"]) {
  test(`rolling back a ${side} ICE restart keeps the connection`, {
    timeout: 30_000,
  }, async (t) => {
    const { a, b, channel, remote } = pair(t);
    await negotiate(a, b);
    await opened(channel, remote);
    const snapshot = (peer) => [
      peer.localDescription.sdp,
      peer.remoteDescription.sdp,
      peer.sctp.transport.iceTransport.getLocalCandidates().map((c) => c.candidate),
      peer.sctp.transport.iceTransport.getRemoteCandidates().map((c) => c.candidate),
      peer.iceGatheringState,
    ];
    const peer = side === "local" ? a : b;
    const before = snapshot(peer);
    a.restartIce();
    await a.setLocalDescription();
    if (side === "remote") {
      await b.setRemoteDescription(await gathered(a));
      await b.setRemoteDescription({ type: "rollback" });
    }
    await a.setLocalDescription({ type: "rollback" });
    assert.deepEqual(snapshot(peer), before);
    await ping(channel, remote, "after rollback");

    // The restart is still requested, and can complete afterwards.
    await negotiate(a, b);
    await Promise.all([moved(a), moved(b)]);
    await ping(channel, remote, "after restart");
  });
}

test("ICE can restart repeatedly", { timeout: 30_000 }, async (t) => {
  const { a, b, channel, remote } = pair(t);
  await negotiate(a, b);
  await opened(channel, remote);
  for (let round = 0; round < 4; round += 1) {
    const [first, second] = round % 2 ? [b, a] : [a, b];
    first.restartIce();
    await negotiate(first, second);
    await ping(channel, remote, `during ${round}`);
    if (round > 1) await Promise.all([moved(a), moved(b)]);
  }
  // Renegotiation without a restart keeps the generation.
  const own = ufrag(a.localDescription);
  await negotiate(b, a);
  assert.equal(ufrag(a.localDescription), own);
  await ping(remote, channel, "done");
});

test("renegotiating while ICE restarts does not cancel the restart", async (t) => {
  const { a, b, channel, remote } = pair(t);
  await negotiate(a, b);
  await opened(channel, remote);
  a.restartIce();
  await negotiate(a, b);
  const restarted = ufrag(a.localDescription);
  await a.setLocalDescription();
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription();
  await a.setRemoteDescription(b.localDescription);
  await b.setLocalDescription();
  await b.setLocalDescription({ type: "rollback" });
  assert.equal(ufrag(a.localDescription), restarted);
  await Promise.all([moved(a), moved(b)]);
  await ping(channel, remote, "moved");
});

test("a process exits after rolling back an ICE restart and closing", () => {
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `(async () => {
        const { RTCPeerConnection } = require(${JSON.stringify(require.resolve("../"))});
        const a = new RTCPeerConnection();
        const b = new RTCPeerConnection();
        const channel = a.createDataChannel("data");
        const open = new Promise((resolve) => (channel.onopen = resolve));
        const negotiate = async () => {
          await a.setLocalDescription();
          await b.setRemoteDescription(a.localDescription);
          await b.setLocalDescription();
          await a.setRemoteDescription(b.localDescription);
        };
        a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate).catch(() => {});
        b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate).catch(() => {});
        await negotiate();
        await open;
        a.restartIce();
        await a.setLocalDescription();
        await new Promise(setImmediate);
        await a.setLocalDescription({ type: "rollback" });
        await negotiate();
        a.close();
        b.close();
        console.log("closed");
      })();`,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "closed\n");
});

test("a peer that does not follow an ICE restart stays connected", {
  timeout: 30_000,
}, async (t) => {
  // A multiplexed port cannot carry two ICE generations.
  const { a, b, channel, remote } = pair(t, (_, peer) =>
    nonstandard.configurePeerConnection(peer, { enableIceUdpMux: true }),
  );
  await negotiate(a, b);
  await opened(channel, remote);
  const answered = ufrag(b.localDescription);
  a.restartIce();
  await negotiate(a, b);
  assert.equal(ufrag(b.localDescription), answered);
  assert.equal(a.iceGatheringState, "complete");
  await new Promise((resolve) => setTimeout(resolve, 7000));
  assert.equal(a.connectionState, "connected");
  assert.equal(b.connectionState, "connected");
  await ping(channel, remote, "still here");
  await ping(remote, channel, "me too");
});

for (const restart of ["createOffer({ iceRestart: true })", "restartIce()"]) {
  test(`${restart} before the first answer still connects`, { timeout: 30_000 }, async (t) => {
    const { a, b, channel, remote } = pair(t);
    await a.setLocalDescription();
    await gathered(a);
    if (restart === "restartIce()") a.restartIce();
    await a.setLocalDescription(await a.createOffer({ iceRestart: restart !== "restartIce()" }));
    await b.setRemoteDescription(await gathered(a));
    await b.setLocalDescription();
    await a.setRemoteDescription(await gathered(b));
    await opened(channel, remote);
    await ping(channel, remote, "from a");
    await ping(remote, channel, "from b");
  });
}

test("candidates of a restart offer wait for the local answer", async (t) => {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  const channel = offerer.createDataChannel("restart");
  const opened = once(channel, "open");
  offerer.onicecandidate = ({ candidate }) => answerer.addIceCandidate(candidate);
  answerer.onicecandidate = ({ candidate }) => offerer.addIceCandidate(candidate);
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await opened;

  const candidates = [];
  offerer.onicecandidate = ({ candidate }) => candidate?.candidate && candidates.push(candidate);
  offerer.restartIce();
  await offerer.setLocalDescription();
  // iceGatheringState is still "complete" from the first generation at this point.
  await until(
    offerer,
    "icegatheringstatechange",
    () => candidates.length > 0 && offerer.iceGatheringState === "complete",
  );
  await answerer.setRemoteDescription(offerer.localDescription);
  for (const candidate of candidates) await answerer.addIceCandidate(candidate);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  assert.equal(answerer.signalingState, "stable");
  assert.equal(channel.readyState, "open");
});
