"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

// A browser page offers these next to its data channel.
const AUDIO = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=rtpmap:111 opus/48000/2"];

function sections(sdp) {
  const [session, ...media] = sdp.split(/\r\n(?=m=)/);
  return { session, media: media.map((section) => section.trimEnd().split("\r\n")) };
}

function serialize({ session, media }) {
  return `${[session, ...media.map((lines) => lines.join("\r\n"))].join("\r\n")}\r\n`;
}

function mids(sdp) {
  return sections(sdp).media.map((lines) => [
    lines[0].split(" ")[0],
    lines[0].split(" ")[1] === "0" ? "rejected" : "accepted",
    lines.find((line) => line.startsWith("a=mid:")).slice(6),
  ]);
}

const bundle = (sdp) => /a=group:BUNDLE (.*)/.exec(sdp)?.[1];

// Rewrites a data-only offer into the one a page with audio would send.
function withAudio(description, { mid, dataMid = "0", position, transport }) {
  const parsed = sections(description.sdp);
  const data = parsed.media
    .find((lines) => lines[0].startsWith("m=application"))
    .map((line) => (line.startsWith("a=mid:") ? `a=mid:${dataMid}` : line));
  const own = ["a=ice-ufrag:audio", "a=ice-pwd:audioaudioaudioaudioaudio"];
  const shared = data.filter((line) => /^a=ice-(?:ufrag|pwd)/.test(line));
  const audio = [...AUDIO, `a=mid:${mid}`, ...(transport === "shared" ? shared : own)];
  const media = position === "first" ? [audio, data] : [data, audio];
  const order = position === "first" ? `${mid} ${dataMid}` : `${dataMid} ${mid}`;
  const session = parsed.session.replace(/a=group:BUNDLE.*/, `a=group:BUNDLE ${order}`);
  return { type: description.type, sdp: serialize({ session, media }) };
}

// The page's side of an answer: a data-only peer applies only its own section.
function dataOnly(description) {
  const parsed = sections(description.sdp);
  const data = parsed.media
    .find((lines) => lines[0].startsWith("m=application"))
    .map((line) => (line.startsWith("a=mid:") ? "a=mid:0" : line));
  const session = parsed.session.replace(/a=group:BUNDLE.*/, "a=group:BUNDLE 0");
  return { type: description.type, sdp: serialize({ session, media: [data] }) };
}

function once(target, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 10000);
    target.addEventListener(
      type,
      (event) => {
        clearTimeout(timer);
        resolve(event);
      },
      { once: true },
    );
  });
}

async function gathered(peer) {
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription;
}

function peers(t) {
  const pair = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of pair) peer.close();
  });
  return pair;
}

for (const transport of ["shared", "separate"]) {
  test(`data connects when the offer lists audio first with a ${transport} transport`, async (t) => {
    const [page, node] = peers(t);
    const channel = page.createDataChannel("page");
    await page.setLocalDescription();
    const offer = withAudio(await gathered(page), {
      mid: "0",
      dataMid: "1",
      position: "first",
      transport,
    });
    await node.setRemoteDescription(offer);
    await node.setLocalDescription();
    const answer = await gathered(node);
    // Rejecting the section that carries the bundle would reject the data too.
    const audio = transport === "shared" ? "accepted" : "rejected";
    assert.deepEqual(mids(answer.sdp), [
      ["m=audio", audio, "0"],
      ["m=application", "accepted", "1"],
    ]);
    assert.equal(bundle(answer.sdp), transport === "shared" ? "0 1" : "1");
    assert.match(answer.sdp, /m=audio.*a=inactive.*m=application/s);
    await page.setRemoteDescription(dataOnly(answer));
    if (channel.readyState !== "open") await once(channel, "open");

    // Later offers from this side keep the same sections.
    await node.setLocalDescription();
    assert.deepEqual(mids(node.localDescription.sdp), mids(answer.sdp));
  });
}

test("audio added to an established data connection is rejected in place", async (t) => {
  const [page, node] = peers(t);
  const channel = page.createDataChannel("page");
  await page.setLocalDescription();
  await node.setRemoteDescription(await gathered(page));
  await node.setLocalDescription();
  await page.setRemoteDescription(await gathered(node));
  if (channel.readyState !== "open") await once(channel, "open");

  const offer = withAudio(page.localDescription, { mid: "1", position: "last" });
  const expected = [
    ["m=application", "accepted", "0"],
    ["m=audio", "rejected", "1"],
  ];
  await node.setRemoteDescription(offer);
  assert.deepEqual(mids((await node.createAnswer()).sdp), expected);
  await node.setLocalDescription();
  assert.deepEqual(mids(node.localDescription.sdp), expected);
  assert.equal(node.signalingState, "stable");
  assert.equal(channel.readyState, "open");
});

test("data negotiates after an offer that only had audio", async (t) => {
  const [page, node] = peers(t);
  const session = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0";
  const audio = [
    ...AUDIO,
    "a=mid:0",
    "a=setup:actpass",
    "a=ice-ufrag:gone",
    "a=ice-pwd:gonegonegonegonegonegone",
    `a=fingerprint:sha-256 ${Array(32).fill("AA").join(":")}`,
  ];
  await node.setRemoteDescription({ type: "offer", sdp: serialize({ session, media: [audio] }) });
  await node.addIceCandidate({
    candidate: "candidate:1 1 udp 2113937151 127.0.0.1 9 typ host",
    sdpMid: "0",
  });
  const answer = await node.createAnswer();
  assert.deepEqual(mids(answer.sdp), [["m=audio", "rejected", "0"]]);
  await node.setLocalDescription(answer);
  assert.equal(node.signalingState, "stable");
  assert.equal(node.sctp, null);

  // The new data section must not reuse the mid of the rejected audio.
  const channel = node.createDataChannel("node");
  await node.setLocalDescription();
  const offer = await gathered(node);
  assert.deepEqual(mids(offer.sdp), [
    ["m=audio", "rejected", "0"],
    ["m=application", "accepted", "1"],
  ]);
  await page.setRemoteDescription(dataOnly(offer));
  await page.setLocalDescription();
  const reply = withAudio(await gathered(page), { mid: "0", dataMid: "1", position: "first" });
  await node.setRemoteDescription({
    type: "answer",
    sdp: reply.sdp.replace("m=audio 9", "m=audio 0").replace("BUNDLE 0 1", "BUNDLE 1"),
  });
  if (channel.readyState !== "open") await once(channel, "open");
});
