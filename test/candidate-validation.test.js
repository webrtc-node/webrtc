"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCIceCandidate, RTCPeerConnection } = require("..");

const GOOD = "candidate:1 1 udp 1 127.0.0.1 9 typ host";
const malformed = {
  "a component that is not a number": GOOD.replace("1 1 udp", "1 x udp"),
  "a priority that is not a number": GOOD.replace("udp 1", "udp abc"),
  "a priority above 32 bits": GOOD.replace("udp 1", "udp 99999999999"),
  "a port that is not a number": GOOD.replace("9 typ", "xyz typ"),
  "a port above 65535": GOOD.replace("9 typ", "99999 typ"),
  "a related port that is not a number": `${GOOD} raddr 127.0.0.1 rport nope`,
  "a related port above 65535": `${GOOD.replace("host", "srflx")} raddr 127.0.0.1 rport 99999`,
  "a related port without an address": `${GOOD} rport -1`,
  "a generation that is not a number": `${GOOD} foo bar generation nope`,
  "an unknown TCP type": `${GOOD} tcptype nope`,
};

function peers(t) {
  const list = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of list) peer.close();
  });
  return list;
}

async function offer(peer) {
  const channel = peer.createDataChannel("data");
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return { channel, description: peer.localDescription.toJSON() };
}

const append = ({ type, sdp }, candidate) => ({ type, sdp: `${sdp}a=${candidate}\r\n` });

for (const [name, candidate] of Object.entries(malformed)) {
  test(`a candidate with ${name} is rejected before the local answer`, async (t) => {
    const [a, b] = peers(t);
    await b.setRemoteDescription((await offer(a)).description);
    await assert.rejects(b.addIceCandidate({ candidate, sdpMid: "0" }), {
      name: "OperationError",
    });
    assert.ok(!b.remoteDescription.sdp.includes(candidate));
    await b.setLocalDescription();
    assert.equal(b.signalingState, "stable");
  });

  test(`a candidate with ${name} is rejected on a stable connection`, async (t) => {
    const [a, b] = peers(t);
    await b.setRemoteDescription((await offer(a)).description);
    await b.setLocalDescription();
    await assert.rejects(b.addIceCandidate({ candidate, sdpMid: "0" }), {
      name: "OperationError",
    });
    assert.ok(!b.remoteDescription.sdp.includes(candidate));
  });

  test(`a description that contains a candidate with ${name} changes nothing`, async (t) => {
    const [a, b] = peers(t);
    const { channel, description } = await offer(a);
    const opened = once(channel, "open");
    const broken = append(description, candidate);
    const isSyntaxError = (error) => {
      assert.equal(error.errorDetail, "sdp-syntax-error");
      return true;
    };
    await assert.rejects(b.setRemoteDescription(broken), (error) => {
      const line = broken.sdp.split("\r\n")[error.sdpLineNumber - 1];
      return isSyntaxError(error) && line === `a=${candidate}`;
    });
    assert.equal(b.signalingState, "stable");
    assert.equal(b.remoteDescription, null);
    await b.setRemoteDescription(description);
    await b.setLocalDescription();
    while (b.iceGatheringState !== "complete") await once(b, "icegatheringstatechange");
    const answer = b.localDescription.toJSON();
    await assert.rejects(a.setRemoteDescription(append(answer, candidate)), isSyntaxError);
    assert.equal(a.signalingState, "have-local-offer");
    await a.setRemoteDescription(answer);
    await opened;
  });
}

test("candidates with an unknown transport or type are ignored", async (t) => {
  const [a, b] = peers(t);
  await b.setRemoteDescription((await offer(a)).description);
  await b.setLocalDescription();
  for (const candidate of [GOOD.replace("udp", "ssltcp"), GOOD.replace("host", "other")]) {
    await b.addIceCandidate({ candidate, sdpMid: "0" });
  }
});

test("incomplete candidate extensions are accepted, as in Chrome", async (t) => {
  const [a, b] = peers(t);
  await b.setRemoteDescription((await offer(a)).description);
  for (const extension of [
    "raddr 127.0.0.1 rport 0",
    "raddr 127.0.0.1 rport",
    "raddr 127.0.0.1",
    "raddr",
    "generation 0 raddr 127.0.0.1 rport nope",
    "foo generation nope",
    "generation 4294967295 network-id 1 network-cost 65535",
  ]) {
    await b.addIceCandidate({ candidate: `${GOOD} ${extension}`, sdpMid: "0" });
  }
  await b.setLocalDescription();
  assert.equal(b.signalingState, "stable");
});

test("candidate members are read once and converted as in WebIDL", async (t) => {
  const members = ["candidate", "sdpMLineIndex", "sdpMid", "usernameFragment"];
  const constructorMembers = [...members, "relayProtocol", "url"];
  const reads = [];
  const values = { candidate: GOOD, sdpMid: "0" };
  const init = {};
  for (const name of constructorMembers) {
    Object.defineProperty(init, name, {
      get() {
        reads.push(name);
        return values[name];
      },
    });
  }
  assert.equal(new RTCIceCandidate(init).candidate, GOOD);
  assert.deepEqual(reads, constructorMembers);

  const [a, b] = peers(t);
  await b.setRemoteDescription((await offer(a)).description);
  reads.length = 0;
  await b.addIceCandidate(init);
  assert.deepEqual(reads, members);
  // A null candidate ends the candidates here, although WebIDL turns it into text.
  await b.addIceCandidate({ candidate: null });
  assert.equal(new RTCIceCandidate({ candidate: null, sdpMid: "0" }).candidate, "null");

  for (const [value, expected] of [
    [-1, 65535],
    [65536, 0],
    [1.9, 1],
    ["1", 1],
    [NaN, 0],
  ]) {
    assert.equal(new RTCIceCandidate({ sdpMLineIndex: value }).sdpMLineIndex, expected);
  }
});
