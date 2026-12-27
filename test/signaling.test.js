"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, nonstandard } = require("..");

function peers(t) {
  const offerer = new RTCPeerConnection();
  const answerer = new RTCPeerConnection();
  t.after(() => {
    offerer.close();
    answerer.close();
  });
  return [offerer, answerer];
}

function waitFor(target, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(type, onEvent);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 5000);
    function onEvent(event) {
      clearTimeout(timer);
      target.removeEventListener(type, onEvent);
      resolve(event);
    }
    target.addEventListener(type, onEvent);
  });
}

test("SCTP limits wait for the paired peer to apply its remote description", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("early-ice");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  assert.equal(answerer._pairedPeer, offerer);
  assert.equal(offerer.remoteDescription, null);

  // ICE can become usable before both JavaScript description operations finish.
  answerer._iceConnectionState = "connected";
  answerer._sctpConnectedTransitionReady = true;
  answerer._updateSctpTransport();
  assert.equal(answerer.sctp.state, "connecting");
  assert.equal(answerer.sctp.maxChannels, null);
});

test("original and pre-gathering offers coordinate SCTP without claiming the caller", async (t) => {
  const [caller, callee] = peers(t);
  caller.createDataChannel("early");
  const offer = await caller.createOffer();
  let early;
  caller.onsignalingstatechange = () => {
    early ??= caller.localDescription.toJSON();
  };
  await caller.setLocalDescription(offer);
  await callee.setRemoteDescription(offer);
  assert.ok(callee._pairedPeer === caller);
  assert.equal(caller._pairedPeer, null);
  assert.ok(caller._localDescriptionPairingKeys.has(`offer\n${early.sdp}`));
  await callee.setLocalDescription();
  callee._iceConnectionState = "connected";
  callee._sctpConnectedTransitionReady = true;
  callee._updateSctpTransport();
  assert.equal(callee.sctp.maxChannels, null);
  await caller.setRemoteDescription(callee.localDescription);
  assert.ok(caller._pairedPeer === callee);
});

test("candidate updates preserve offer snapshots within the pairing limit", async (t) => {
  const [caller, callee] = peers(t);
  caller.createDataChannel("multiple interfaces");
  const offer = await caller.createOffer();
  let early;
  caller.onsignalingstatechange = () => {
    early ??= caller.localDescription.toJSON();
  };
  await caller.setLocalDescription(offer);
  for (let index = 1; index <= 8; index++) {
    caller._handleNativeEvent({
      type: "localcandidate",
      candidate: {
        sdpMid: "0",
        candidate: `candidate:${index} 1 UDP 2122260223 192.0.2.${index} 5000 typ host`,
      },
    });
  }
  assert.match(caller.localDescription.sdp, /192\.0\.2\.8 /);
  assert.ok(caller._localDescriptionPairingKeys.size <= 4);
  for (const snapshot of [offer, early, caller.localDescription]) {
    assert.ok(caller._localDescriptionPairingKeys.has(`offer\n${snapshot.sdp}`));
  }
  await callee.setRemoteDescription({ ...offer });
  assert.equal(callee._pairedPeer, caller);
  assert.equal(caller._pairedPeer, null);
});

test("pipelined offer, answer, and description operations negotiate a usable data channel", async (t) => {
  const [offerer, answerer] = peers(t);
  const local = offerer.createDataChannel("pipeline");
  const incoming = waitFor(answerer, "datachannel");
  await Promise.all([offerer.createOffer(), offerer.setLocalDescription({ type: "offer" })]);
  while (offerer.iceGatheringState !== "complete")
    await waitFor(offerer, "icegatheringstatechange");
  const order = [];
  const record = (name, promise) =>
    promise.then((value) => {
      order.push(name);
      return value;
    });
  const [, answer] = await Promise.all([
    record("remote", answerer.setRemoteDescription(offerer.localDescription)),
    record("answer", answerer.createAnswer()),
    record("local", answerer.setLocalDescription({ type: "answer" })),
  ]);
  assert.equal(answer.type, "answer");
  assert.deepEqual(order, ["remote", "answer", "local"]);
  assert.equal(answerer.signalingState, "stable");
  await offerer.setRemoteDescription(answerer.localDescription);
  const { channel: remote } = await incoming;
  if (local.readyState !== "open") await waitFor(local, "open");
  if (remote.readyState !== "open") await waitFor(remote, "open");
  const message = waitFor(remote, "message");
  local.send("pipelined negotiation works");
  assert.equal((await message).data, "pipelined negotiation works");
});

test("local descriptions dispatch their state changes before late native notifications", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("signaling-event");
  for (const peer of [offerer, answerer]) {
    const handle = peer._handleNativeEvent.bind(peer);
    peer._handleNativeEvent = (event) => {
      if (event.type !== "signalingstatechange") handle(event);
    };
  }

  const offerStates = [];
  offerer.addEventListener("signalingstatechange", () => {
    offerStates.push([offerer.signalingState, offerer.pendingLocalDescription?.type]);
  });
  await offerer.setLocalDescription(await offerer.createOffer());
  assert.deepEqual(offerStates, [["have-local-offer", "offer"]]);

  await answerer.setRemoteDescription(offerer.localDescription);
  const answerStates = [];
  answerer.addEventListener("signalingstatechange", () => {
    answerStates.push([answerer.signalingState, answerer.currentLocalDescription?.type]);
  });
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription(answer);
  assert.deepEqual(answerStates, [["stable", "answer"]]);

  await offerer.setRemoteDescription(answerer.localDescription);
  const notify = RTCPeerConnection.prototype._handleNativeEvent;
  notify.call(offerer, { type: "signalingstatechange", state: "have-local-offer" });
  notify.call(offerer, { type: "signalingstatechange", state: "stable" });
  notify.call(answerer, { type: "signalingstatechange", state: "stable" });
  assert.deepEqual(offerStates, [
    ["have-local-offer", "offer"],
    ["stable", undefined],
  ]);
  assert.deepEqual(answerStates, [["stable", "answer"]]);
});

test("parameterless local descriptions choose their type after preceding queued operations", async (t) => {
  for (const nativeBacked of [false, true]) {
    const [offerer, answerer] = peers(t);
    if (nativeBacked) offerer.createDataChannel("implicit");
    const offer = await offerer.createOffer();
    await Promise.all([answerer.setRemoteDescription(offer), answerer.setLocalDescription()]);
    assert.equal(answerer.signalingState, "stable");
    assert.equal(answerer.localDescription.type, "answer");
    await Promise.all([
      answerer.setRemoteDescription(offer),
      answerer.setLocalDescription(),
      answerer.setLocalDescription(),
    ]);
    assert.equal(answerer.currentLocalDescription.type, "answer");
    assert.equal(answerer.pendingLocalDescription.type, "offer");
    assert.equal(answerer.signalingState, "have-local-offer");
  }
});

test("local description dictionaries infer their type when the queued operation starts", async (t) => {
  for (const initial of [null, {}, { type: "offer" }]) {
    const [offerer, answerer] = peers(t);
    offerer.createDataChannel("implicit type");
    await offerer.setLocalDescription(initial);
    assert.equal(offerer.pendingLocalDescription.type, "offer");
    await Promise.all([
      answerer.setRemoteDescription(offerer.localDescription),
      answerer.setLocalDescription(initial?.type ? { type: "answer" } : {}),
    ]);
    assert.equal(answerer.currentLocalDescription.type, "answer");
    assert.equal(answerer.signalingState, "stable");
  }
});

test("local description dictionaries snapshot supplied SDP and keep remote type required", async (t) => {
  const [offerer, other] = peers(t);
  offerer.createDataChannel("snapshot");
  const offer = await offerer.createOffer();
  const init = { sdp: offer.sdp };
  const applying = offerer.setLocalDescription(init);
  init.sdp = "changed after the call";
  await applying;
  assert.equal(offerer.localDescription.type, "offer");
  await assert.rejects(other.setLocalDescription({ sdp: offer.sdp }), {
    name: "InvalidModificationError",
  });
  await assert.rejects(other.setRemoteDescription({ sdp: offer.sdp }), TypeError);
  assert.throws(() => new RTCSessionDescription({ sdp: offer.sdp }), TypeError);
});

test("generating local SDP after the first channel replaces a cached offer without a data section", async (t) => {
  for (const init of [{}, { type: "offer" }]) {
    const [pc] = peers(t);
    const oldOffer = await pc.createOffer();
    assert.doesNotMatch(oldOffer.sdp, /^m=application /m);
    pc.createDataChannel("first");
    await pc.setLocalDescription(init);
    assert.match(pc.pendingLocalDescription.sdp, /^m=application /m);
  }
});

test("an empty provisional answer uses the current remote offer after renegotiation", async (t) => {
  const [offerer, answerer] = peers(t);
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  const oldAnswer = await answerer.createAnswer();
  assert.doesNotMatch(oldAnswer.sdp, /^m=application /m);
  await answerer.setLocalDescription(oldAnswer);
  await offerer.setRemoteDescription(oldAnswer);

  offerer.createDataChannel("provisional");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription({ type: "pranswer" });
  assert.equal(answerer.signalingState, "have-local-pranswer");
  assert.match(answerer.pendingLocalDescription.sdp, /^m=application /m);
  await answerer.setLocalDescription({});
  assert.equal(answerer.currentLocalDescription.type, "answer");
});

test("an implicit offer retains a data section first negotiated as the answerer", async (t) => {
  const [offerer, answerer] = peers(t);
  const oldOffer = await answerer.createOffer();
  assert.doesNotMatch(oldOffer.sdp, /^m=application /m);
  offerer.createDataChannel("remote");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
  await answerer.setLocalDescription();
  assert.match(answerer.pendingLocalDescription.sdp, /^m=application /m);
});

test("queued state validation observes rollback and earlier rejected operations", async (t) => {
  const [offerer, answerer] = peers(t);
  const offer = await offerer.createOffer();
  await answerer.setRemoteDescription(offer);
  const [rollback, reoffer] = await Promise.allSettled([
    answerer.setRemoteDescription({ type: "rollback" }),
    answerer.createOffer(),
  ]);
  assert.equal(rollback.status, "fulfilled");
  assert.equal(reoffer.status, "fulfilled");
  assert.equal(reoffer.value.type, "offer");
  const results = await Promise.allSettled([
    answerer.setRemoteDescription({ type: "offer", sdp: "invalid" }),
    answerer.createAnswer(),
    answerer.setRemoteDescription(offer),
    answerer.createAnswer(),
  ]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["rejected", "rejected", "fulfilled", "fulfilled"],
  );
  assert.equal(results[0].reason.name, "OperationError");
  assert.equal(results[1].reason.name, "InvalidStateError");
  assert.equal(results[3].value.type, "answer");
});

test("createAnswer rejects in stable after an answer has been applied", async (t) => {
  const [offerer, answerer] = peers(t);
  await answerer.setRemoteDescription(await offerer.createOffer());
  await answerer.setLocalDescription();
  assert.notEqual(answerer.remoteDescription, null);
  await assert.rejects(answerer.createAnswer(), { name: "InvalidStateError" });
});

test("parameterless local descriptions finalize a provisional answer", async (t) => {
  const [offerer, answerer] = peers(t);
  await answerer.setRemoteDescription(await offerer.createOffer());
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription({ ...answer, type: "pranswer" });
  assert.equal(answerer.signalingState, "have-local-pranswer");
  await answerer.setLocalDescription();
  assert.equal(answerer.localDescription.type, "answer");
  assert.equal(answerer.signalingState, "stable");
});

test("provisional answers keep their signaling state when it is resynchronized", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("provisional");
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription({ ...answer, type: "pranswer" });
  await offerer.setRemoteDescription({ ...answer, type: "pranswer" });

  // Native state events and connection updates resynchronize the state from
  // the pending descriptions; that must not undo either provisional answer.
  answerer._syncSignalingStateFromDescriptions();
  offerer._syncSignalingStateFromDescriptions();
  assert.equal(answerer.signalingState, "have-local-pranswer");
  assert.equal(offerer.signalingState, "have-remote-pranswer");

  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answer);
  assert.equal(answerer.signalingState, "stable");
  assert.equal(offerer.signalingState, "stable");
});

test("end-of-candidates waits for queued remote descriptions and remains ordered with local descriptions", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("candidates");
  const offer = await offerer.createOffer();
  const order = [];
  const record = (name, promise) => promise.then(() => order.push(name));
  await Promise.all([
    record("remote", answerer.setRemoteDescription(offer)),
    record("null", answerer.addIceCandidate(null)),
    record("undefined", answerer.addIceCandidate()),
    record("empty", answerer.addIceCandidate({})),
    record("local", answerer.setLocalDescription()),
  ]);
  assert.deepEqual(order, ["remote", "null", "undefined", "empty", "local"]);
  assert.match(answerer.remoteDescription.sdp, /a=end-of-candidates/);
  assert.equal(answerer.signalingState, "stable");
});

test("all end-of-candidates forms reject without a remote description", async (t) => {
  const [peer] = peers(t);
  for (const candidate of [null, undefined, {}]) {
    await assert.rejects(peer.addIceCandidate(candidate), { name: "InvalidStateError" });
  }
  await assert.rejects(peer.addIceCandidate(), { name: "InvalidStateError" });
});

test("same-process ICE candidates respect operation order and drain without deadlocking", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("local-candidates");
  const candidateEvent = waitFor(offerer, "icecandidate");
  await offerer.setLocalDescription();
  const { candidate } = await candidateEvent;
  assert.ok(candidate);
  const order = [];
  const record = (name, promise) => promise.then(() => order.push(name));
  await Promise.all([
    record(
      "early",
      assert.rejects(answerer.addIceCandidate(candidate), { name: "InvalidStateError" }),
    ),
    record("remote", answerer.setRemoteDescription(offerer.localDescription)),
    record("local", answerer.setLocalDescription()),
    record("late", answerer.addIceCandidate(candidate)),
  ]);
  assert.deepEqual(order, ["early", "remote", "local", "late"]);
  assert.equal(answerer.signalingState, "stable");
  assert.ok(answerer.remoteDescription.sdp.includes(candidate.candidate));
});

test("closing from a signaling callback leaves active and queued promises pending", async (t) => {
  for (const nativeBacked of [false, true]) {
    const [offerer, peer] = peers(t);
    if (nativeBacked) offerer.createDataChannel("closing");
    const offer = await offerer.createOffer();
    let closed;
    const closedEvent = new Promise((resolve) => {
      closed = resolve;
    });
    peer.addEventListener("signalingstatechange", () => {
      if (peer.signalingState === "closed") return;
      peer.close();
      closed();
    });
    const settled = [];
    for (const promise of [
      peer.setRemoteDescription(offer),
      peer.createAnswer(),
      peer.setLocalDescription(),
    ]) {
      promise.then(
        () => settled.push("fulfilled"),
        () => settled.push("rejected"),
      );
    }
    await closedEvent;
    await delay(30);
    assert.deepEqual(settled, []);
    assert.equal(peer.signalingState, "closed");
    assert.equal(peer._operationsPending, 0);
  }
  const [closedDuringConversion] = peers(t);
  const converted = closedDuringConversion.createOffer({
    get iceRestart() {
      closedDuringConversion.close();
      return false;
    },
  });
  await assert.rejects(converted, { name: "InvalidStateError" });
});

test("queued descriptions use the argument snapshot taken when the method is called", async (t) => {
  const [offerer, answerer] = peers(t);
  const offer = await offerer.createOffer();
  for (const mutable of [{ ...offer }, new RTCSessionDescription(offer)]) {
    const pending = answerer.setRemoteDescription(mutable);
    mutable.type = "rollback";
    mutable.sdp = "invalid";
    await pending;
    assert.equal(answerer.remoteDescription.type, "offer");
    assert.equal(answerer.remoteDescription.sdp, offer.sdp);
  }
});

test("an inline candidate and its trickled copy share one transport entry", async (t) => {
  const [caller, callee] = peers(t);
  caller.createDataChannel("inline");
  await caller.setLocalDescription();
  while (caller.iceGatheringState !== "complete") await waitFor(caller, "icegatheringstatechange");
  await callee.setRemoteDescription(caller.localDescription.toJSON());
  const ice = callee.sctp.transport.iceTransport;
  const before = ice.getRemoteCandidates();
  assert.ok(before.length);
  const { candidate, sdpMid } = before[0];
  await callee.addIceCandidate({ candidate, sdpMid });
  assert.deepEqual(ice.getRemoteCandidates(), before);
});

test("queued and buffered ICE candidates snapshot mutable candidate objects", async (t) => {
  const [offerer, answerer] = peers(t);
  offerer.createDataChannel("candidate-snapshot");
  const offer = await offerer.createOffer();
  const candidate = { candidate: "", sdpMLineIndex: 0 };
  const pending = [answerer.setRemoteDescription(offer), answerer.addIceCandidate(candidate)];
  candidate.candidate = "invalid";
  candidate.sdpMLineIndex = 99;
  await Promise.all(pending);
  assert.match(answerer.remoteDescription.sdp, /a=end-of-candidates/);

  const [localOfferer, localAnswerer] = peers(t);
  const local = localOfferer.createDataChannel("local-candidate-snapshot");
  const incoming = waitFor(localAnswerer, "datachannel");
  const gathered = waitFor(localOfferer, "icecandidate");
  await localOfferer.setLocalDescription();
  const localCandidate = (await gathered).candidate.toJSON();
  const expected = localCandidate.candidate;
  const withoutCandidates = localOfferer.localDescription.toJSON();
  withoutCandidates.sdp = withoutCandidates.sdp.replace(
    /^a=(?:candidate:.*|end-of-candidates)\r?\n/gm,
    "",
  );
  const applying = localAnswerer.setRemoteDescription(withoutCandidates);
  const buffered = localAnswerer.addIceCandidate(localCandidate);
  localCandidate.candidate = "invalid";
  await Promise.all([applying, buffered]);
  await localAnswerer.setLocalDescription();
  assert.ok(localAnswerer.remoteDescription.sdp.includes(expected));
  while (localAnswerer.iceGatheringState !== "complete")
    await waitFor(localAnswerer, "icegatheringstatechange");
  await localOfferer.setRemoteDescription(localAnswerer.localDescription);
  const { channel: remote } = await incoming;
  if (local.readyState !== "open") await waitFor(local, "open");
  if (remote.readyState !== "open") await waitFor(remote, "open");
  const message = waitFor(remote, "message");
  local.send("buffered candidate reached native transport");
  assert.equal((await message).data, "buffered candidate reached native transport");
});

test("repeated renegotiation keeps the same-process pairing registry bounded", async (t) => {
  const { localDescriptionOwnerFinalizer } = require("../dist/compatibility/pairing");
  const register = t.mock.method(localDescriptionOwnerFinalizer, "register");
  const [offerer, answerer] = peers(t);
  offerer.onicecandidate = ({ candidate }) => {
    if (candidate) answerer.addIceCandidate(candidate).catch(() => {});
  };
  answerer.onicecandidate = ({ candidate }) => {
    if (candidate) offerer.addIceCandidate(candidate).catch(() => {});
  };
  const channel = offerer.createDataChannel("renegotiated");
  const remoteChannel = waitFor(answerer, "datachannel");
  async function negotiate() {
    await offerer.setLocalDescription(await offerer.createOffer());
    await answerer.setRemoteDescription(offerer.localDescription);
    await answerer.setLocalDescription(await answerer.createAnswer());
    await offerer.setRemoteDescription(answerer.localDescription);
  }
  await negotiate();
  const { channel: incoming } = await remoteChannel;
  for (let round = 0; round < 12; round++) {
    offerer.restartIce();
    await negotiate();
  }
  assert.ok(offerer._localDescriptionPairingKeys.size <= 4);
  assert.ok(answerer._localDescriptionPairingKeys.size <= 4);
  assert.equal(register.mock.callCount(), 2);
  assert.equal(offerer._pairedPeer, answerer);
  if (channel.readyState !== "open") await waitFor(channel, "open");
  const received = waitFor(incoming, "message");
  channel.send("after renegotiation");
  assert.equal((await received).data, "after renegotiation");
});

test("explicit process exit joins the default certificate worker", () => {
  const { spawnSync } = require("node:child_process");
  const script = `
    const addon = require("./dist/native/load").loadNative();
    const stop = addon.stopCertificatePool;
    addon.stopCertificatePool = () => {
      stop();
      require("node:fs").writeSync(1, "joined");
    };
    const { native } = require("./dist/native/binding");
    native.takeDefaultCertificate();
    process.exit(23);
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: require("node:path").resolve(__dirname, ".."),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 23, result.stderr);
  assert.equal(result.stdout, "joined");
});

test("peer connections without configured certificates each use their own certificate", async (t) => {
  const connections = Array.from({ length: 12 }, () => new RTCPeerConnection());
  t.after(() => {
    for (const pc of connections) pc.close();
  });
  const fingerprints = [];
  for (const pc of connections) {
    pc.createDataChannel("certificate");
    const offer = await pc.createOffer();
    const fingerprint = /^a=fingerprint:sha-256 ([^\r\n]+)$/im.exec(offer.sdp);
    assert.ok(fingerprint, "offer carries a SHA-256 fingerprint");
    fingerprints.push(fingerprint[1]);
  }
  assert.equal(new Set(fingerprints).size, connections.length);
});

test("negotiationneeded follows data channels, rollback and restartIce", async (t) => {
  const settle = () => delay(20);
  const count = (peer) => {
    const seen = { events: 0 };
    peer.addEventListener("negotiationneeded", () => seen.events++);
    return seen;
  };
  const negotiate = async (from, to) => {
    await from.setLocalDescription();
    await to.setRemoteDescription(from.localDescription);
    await to.setLocalDescription();
    await from.setRemoteDescription(to.localDescription);
  };

  await t.test("rolling back the first offer asks again", async (t) => {
    const [peer] = peers(t);
    const seen = count(peer);
    peer.createDataChannel("rollback");
    await settle();
    await peer.setLocalDescription();
    await peer.setLocalDescription({ type: "rollback" });
    await settle();
    assert.equal(seen.events, 2);
  });

  await t.test("a channel created during an exchange waits for stable", async (t) => {
    const [offerer, answerer] = peers(t);
    const seen = [count(offerer), count(answerer)];
    await offerer.setLocalDescription(await offerer.createOffer());
    offerer.createDataChannel("offerer");
    await answerer.setRemoteDescription(offerer.localDescription);
    answerer.createDataChannel("answerer");
    await settle();
    assert.deepEqual(
      seen.map(({ events }) => events),
      [0, 0],
    );
    await answerer.setLocalDescription();
    await offerer.setRemoteDescription(answerer.localDescription);
    await settle();
    assert.deepEqual(
      seen.map(({ events }) => events),
      [1, 1],
    );
  });

  for (const [name, exchange, expected] of [
    ["is satisfied by its offer", (a, b) => negotiate(a, b), 1],
    ["survives a rollback", rollBackOffer, 2],
    ["survives a remote offer without a restart", (a, b) => negotiate(b, a), 2],
  ]) {
    await t.test(`restartIce ${name}`, async (t) => {
      const [offerer, answerer] = peers(t);
      offerer.createDataChannel("restart");
      await negotiate(offerer, answerer);
      const seen = count(offerer);
      offerer.restartIce();
      await settle();
      await exchange(offerer, answerer);
      await settle();
      assert.equal(seen.events, expected);
    });
  }

  await t.test("restartIce during an offer asks again once stable", async (t) => {
    const [offerer, answerer] = peers(t);
    offerer.createDataChannel("restart");
    await negotiate(offerer, answerer);
    const seen = count(offerer);
    await offerer.setLocalDescription();
    offerer.restartIce();
    await answerer.setRemoteDescription(offerer.localDescription);
    await answerer.setLocalDescription();
    assert.equal(seen.events, 0);
    await offerer.setRemoteDescription(answerer.localDescription);
    await settle();
    assert.equal(seen.events, 1);
  });

  async function rollBackOffer(peer) {
    await peer.setLocalDescription();
    await peer.setLocalDescription({ type: "rollback" });
  }
});

test("either side can renegotiate after a remote ICE restart that native cannot follow", async (t) => {
  const [page, node] = peers(t);
  nonstandard.configurePeerConnection(node, { enableIceUdpMux: true });
  const channel = page.createDataChannel("restart");
  const opened = Promise.all([waitFor(channel, "open"), waitFor(node, "datachannel")]);
  trickle(page, node);
  await page.setLocalDescription();
  await node.setRemoteDescription(page.localDescription);
  await node.setLocalDescription();
  await page.setRemoteDescription(node.localDescription);
  const [, { channel: remoteChannel }] = await opened;

  // A browser answers and offers with new credentials from here on.
  const restarted = (type) => ({
    type,
    sdp: page.localDescription.sdp
      .replace(/a=ice-ufrag:.*/g, "a=ice-ufrag:restarted")
      .replace(/a=ice-pwd:.*/g, "a=ice-pwd:restartedrestartedrestarted")
      .replace(/a=setup:.*/g, type === "offer" ? "a=setup:actpass" : "a=setup:passive"),
  });
  await node.setRemoteDescription(restarted("offer"));
  await node.setLocalDescription();
  for (let round = 0; round < 2; round += 1) {
    await node.setLocalDescription();
    await node.setRemoteDescription(restarted("answer"));
    await node.setRemoteDescription(restarted("offer"));
    await node.setLocalDescription();
    assert.equal(node.signalingState, "stable");
  }
  const message = waitFor(channel, "message");
  remoteChannel.send("still connected");
  assert.equal((await message).data, "still connected");

  function trickle(...pair) {
    for (const [from, to] of [pair, pair.toReversed()]) {
      from.addEventListener("icecandidate", ({ candidate }) => {
        if (candidate) to.addIceCandidate(candidate);
      });
    }
  }
});

test("a lost peer keeps the failed ICE state when native closes the transport", (t) => {
  const [peer] = peers(t);
  const states = [];
  peer.oniceconnectionstatechange = () => states.push(peer.iceConnectionState);
  for (const state of ["checking", "connected", "failed", "closed"]) {
    peer._handleNativeEvent({ type: "iceconnectionstatechange", state });
  }
  assert.deepEqual(states, ["checking", "connected", "failed"]);
});

test("an accessor on a returned description is never called", async (t) => {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const [offerer, answerer] = peers;
  let calls = 0;
  const replaceFields = (description) => {
    for (const name of ["sdp", "type"]) {
      Object.defineProperty(description, name, {
        get() {
          calls++;
          throw new Error("called");
        },
      });
    }
  };
  const channel = offerer.createDataChannel("accessors");
  const opened = once(channel, "open");
  await offerer.setLocalDescription();
  replaceFields(offerer.localDescription);
  while (offerer.iceGatheringState !== "complete") await once(offerer, "icegatheringstatechange");
  const offer = offerer.localDescription.toJSON();
  replaceFields(offerer.localDescription);
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offer);
  replaceFields(answerer.remoteDescription);
  await answerer.setLocalDescription();
  while (answerer.iceGatheringState !== "complete") await once(answerer, "icegatheringstatechange");
  const answer = answerer.localDescription.toJSON();
  replaceFields(answerer.currentLocalDescription);
  await offerer.setRemoteDescription(answer);
  replaceFields(offerer.currentRemoteDescription);
  if (channel.readyState !== "open") await opened;
  const { iceTransport } = offerer.sctp.transport;
  assert.ok(iceTransport.getLocalParameters() && iceTransport.getRemoteParameters());
  assert.equal(calls, 0);
});

test("changing a returned description does not change the connection", async (t) => {
  const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  const [offerer, answerer] = peers;
  const channel = offerer.createDataChannel("copies");
  const opened = once(channel, "open");
  await offerer.setLocalDescription();
  const { sdp } = offerer.localDescription;
  assert.equal(offerer.localDescription, offerer.localDescription);
  assert.equal(offerer.localDescription, offerer.pendingLocalDescription);
  offerer.localDescription.sdp = "changed";
  offerer.pendingLocalDescription.type = "answer";
  assert.equal(offerer.localDescription.type, "offer");
  assert.ok(offerer.localDescription.sdp.startsWith(sdp.slice(0, 40)));

  await answerer.setRemoteDescription(offerer.localDescription);
  answerer.remoteDescription.sdp = "changed";
  await answerer.setLocalDescription();
  assert.notEqual(answerer.remoteDescription.sdp, "changed");
  while (answerer.iceGatheringState !== "complete") {
    await once(answerer, "icegatheringstatechange");
  }
  await offerer.setRemoteDescription(answerer.localDescription);
  if (channel.readyState !== "open") await opened;
});
