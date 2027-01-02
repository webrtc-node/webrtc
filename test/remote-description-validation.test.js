"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../");

function peers(t, count) {
  const list = Array.from({ length: count }, () => new RTCPeerConnection());
  t.after(() => {
    for (const peer of list) peer.close();
  });
  return list;
}

async function offer(peer) {
  peer.createDataChannel("data");
  await peer.setLocalDescription();
  return peer.localDescription.sdp;
}

const rejection = (name) => (error) => {
  assert.equal(error.name, name, error.message);
  return true;
};

test("carriage returns alone do not separate SDP lines", async (t) => {
  const [a, b] = peers(t, 2);
  const sdp = await offer(a);
  for (const broken of [sdp.replaceAll("\r\n", "\r"), sdp.replace("\r\na=mid", "\ra=mid")]) {
    await assert.rejects(b.setRemoteDescription({ type: "offer", sdp: broken }), {
      errorDetail: "sdp-syntax-error",
    });
  }
  await b.setRemoteDescription({ type: "offer", sdp: sdp.replaceAll("\r\n", "\n") });
});

const brokenOffers = {
  "a user fragment with an invalid character": [/a=ice-ufrag:.*/, "a=ice-ufrag:ab$d"],
  "a short user fragment": [/a=ice-ufrag:.*/, "a=ice-ufrag:abc"],
  "a password with an invalid character": [/a=ice-pwd:./, "a=ice-pwd:$"],
  "a short password": [/a=ice-pwd:.*/, "a=ice-pwd:abcdef"],
  "no user fragment": [/a=ice-ufrag:.*\r\n/, ""],
  "no password": [/a=ice-pwd:.*\r\n/, ""],
  "no fingerprint": [/a=fingerprint:.*\r\n/g, ""],
  "an unknown fingerprint algorithm": [/a=fingerprint:sha-256/g, "a=fingerprint:sha-0"],
  "a short fingerprint": [/a=fingerprint:sha-256 .*/g, "a=fingerprint:sha-256 AA:BB"],
};

for (const [name, [pattern, replacement]] of Object.entries(brokenOffers)) {
  test(`a remote offer with ${name} is rejected`, async (t) => {
    const [a, b] = peers(t, 2);
    const sdp = await offer(a);
    const broken = sdp.replace(pattern, replacement);
    assert.notEqual(broken, sdp);
    await assert.rejects(
      b.setRemoteDescription({ type: "offer", sdp: broken }),
      rejection("InvalidAccessError"),
    );
    assert.equal(b.signalingState, "stable");
    assert.equal(b.remoteDescription, null);
    await b.setRemoteDescription({ type: "offer", sdp });
    await b.setLocalDescription();
  });
}

test("a remote offer that repeats a media section identifier is rejected", async (t) => {
  const [a, b] = peers(t, 2);
  const sdp = await offer(a);
  await assert.rejects(
    b.setRemoteDescription({ type: "offer", sdp: sdp + sdp.slice(sdp.indexOf("m=")) }),
    rejection("InvalidAccessError"),
  );
});

test("credentials with the characters of older ICE software are accepted", async (t) => {
  const [a, b] = peers(t, 2);
  const sdp = (await offer(a)).replace(/a=ice-ufrag:.*/, "a=ice-ufrag:a-b=c#d_");
  await b.setRemoteDescription({ type: "offer", sdp });
  await b.setLocalDescription();
});

test("credentials and fingerprints can be session attributes", async (t) => {
  const [a, b] = peers(t, 2);
  const sdp = await offer(a);
  const attributes = sdp.match(/a=(?:ice-ufrag|ice-pwd|fingerprint):.*\r\n/g).join("");
  const media = sdp.indexOf("m=");
  await b.setRemoteDescription({
    type: "offer",
    sdp:
      sdp.slice(0, media).replace(/a=fingerprint:.*\r\n/g, "") +
      attributes +
      sdp.slice(media).replace(/a=(?:ice-ufrag|ice-pwd|fingerprint):.*\r\n/g, ""),
  });
  await b.setLocalDescription();
});

test("a remote answer has to match the offer", async (t) => {
  const [a, b] = peers(t, 2);
  await b.setRemoteDescription({ type: "offer", sdp: await offer(a) });
  await b.setLocalDescription();
  const { sdp } = b.localDescription;
  for (const broken of [
    sdp.slice(0, sdp.indexOf("m=")),
    sdp.replace(/a=mid:.*/, "a=mid:other").replace(/BUNDLE .*/, "BUNDLE other"),
    sdp.replace("m=application", "m=audio"),
    sdp.replace(/a=setup:.*/, "a=setup:actpass"),
  ]) {
    assert.notEqual(broken, sdp);
    await assert.rejects(
      a.setRemoteDescription({ type: "answer", sdp: broken }),
      rejection("InvalidAccessError"),
    );
    assert.equal(a.signalingState, "have-local-offer");
  }
  await a.setRemoteDescription({ type: "answer", sdp });
});

test("a connected peer keeps its remote DTLS identity", { timeout: 30_000 }, async (t) => {
  const [a, b, other] = peers(t, 3);
  a.onicecandidate = ({ candidate }) => b.addIceCandidate(candidate);
  b.onicecandidate = ({ candidate }) => a.addIceCandidate(candidate);
  const [channel, remote] = [a, b].map((peer) =>
    peer.createDataChannel("data", { negotiated: true, id: 0 }),
  );
  await a.setLocalDescription();
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription();
  await a.setRemoteDescription(b.localDescription);
  if (channel.readyState !== "open") await once(channel, "open");
  if (remote.readyState !== "open") await once(remote, "open");

  const [fingerprint] = /a=fingerprint:.*/.exec(await offer(other));
  await a.setLocalDescription();
  await assert.rejects(
    b.setRemoteDescription({
      type: "offer",
      sdp: a.localDescription.sdp.replace(/a=fingerprint:.*/, fingerprint),
    }),
    rejection("InvalidAccessError"),
  );
  await a.setLocalDescription({ type: "rollback" });

  // Another peer answers a restart. DTLS cannot move to it.
  a.onicecandidate = null;
  await a.setLocalDescription(await a.createOffer({ iceRestart: true }));
  const second = peers(t, 1)[0];
  await second.setRemoteDescription(a.localDescription);
  await second.setLocalDescription();
  await assert.rejects(
    a.setRemoteDescription(second.localDescription),
    rejection("OperationError"),
  );
  await a.setLocalDescription({ type: "rollback" });
  channel.send("still connected");
  assert.equal((await once(remote, "message"))[0].data, "still connected");
});
