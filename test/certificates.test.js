"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection, nonstandard } = require("..");

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
};

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

function createPair(t, ...configurations) {
  const peers = [0, 1].map((index) => new RTCPeerConnection(configurations[index]));
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  return peers;
}

async function negotiate(caller, callee, changeAnswer = (answer) => answer) {
  await callee.setRemoteDescription(await describe(caller));
  await caller.setRemoteDescription(changeAnswer(await describe(callee)));
}

// Replaces the first byte of the fingerprint with a different one.
function changeFingerprint({ type, sdp }) {
  const changed = sdp.replace(/(a=fingerprint:sha-256 )(..)/gi, (_, prefix, byte) => {
    return prefix + (byte === "00" ? "01" : "00");
  });
  assert.notEqual(changed, sdp);
  return { type, sdp: changed };
}

test("peers connect with RSA and ECDSA certificates", { timeout: 30000 }, async (t) => {
  const rsa = await RTCPeerConnection.generateCertificate(RSA);
  const ecdsa = await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" });
  const [caller, callee] = createPair(t, { certificates: [rsa] }, { certificates: [ecdsa] });
  const channel = caller.createDataChannel("certificates");
  const opened = once(channel, "open");
  await negotiate(caller, callee);
  await opened;
  for (const [peer, certificate] of [
    [caller, rsa],
    [callee, ecdsa],
  ]) {
    const [{ algorithm, value }] = certificate.getFingerprints();
    const line = `a=fingerprint:${algorithm} ${value}`.toLowerCase();
    assert.ok(peer.localDescription.sdp.toLowerCase().includes(line));
  }
  const remote = nonstandard.getRemoteFingerprint(callee);
  assert.equal(remote.value.toLowerCase(), rsa.getFingerprints()[0].value.toLowerCase());
});

test("certificate generation rejects weak and unsupported algorithms", async () => {
  const unsupported = [
    null,
    { name: "ECDSA", namedCurve: "P-384" },
    { ...RSA, hash: "SHA-1" },
    { ...RSA, hash: { name: "SHA-1" } },
    { ...RSA, modulusLength: 512 },
    { ...RSA, modulusLength: 2048.5 },
    { name: "HMAC" },
  ];
  for (const algorithm of unsupported) {
    await assert.rejects(RTCPeerConnection.generateCertificate(algorithm), {
      name: "NotSupportedError",
    });
  }
});

test("an expired certificate cannot be used", async () => {
  const certificate = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
    expires: 0,
  });
  assert.ok(certificate.expires <= Date.now());
  assert.throws(() => new RTCPeerConnection({ certificates: [certificate] }), {
    name: "InvalidAccessError",
  });
});

test("a peer whose certificate does not match its fingerprint cannot connect", {
  timeout: 30000,
}, async (t) => {
  const [caller, callee] = createPair(t);
  const channel = caller.createDataChannel("mismatch");
  channel.onopen = () => assert.fail("The channel opened");
  callee.ondatachannel = () => assert.fail("The remote peer received a channel");
  const failed = new Promise((resolve) => {
    caller.onconnectionstatechange = () => {
      assert.notEqual(caller.connectionState, "connected");
      if (caller.connectionState === "failed") resolve();
    };
  });
  await negotiate(caller, callee, changeFingerprint);
  await failed;
  assert.notEqual(channel.readyState, "open");
});

test("fingerprint verification can be turned off for one peer", { timeout: 30000 }, async (t) => {
  const [caller, callee] = createPair(t);
  nonstandard.configurePeerConnection(caller, { disableFingerprintVerification: true });
  const channel = caller.createDataChannel("unverified");
  const opened = once(channel, "open");
  await negotiate(caller, callee, changeFingerprint);
  await opened;
});
