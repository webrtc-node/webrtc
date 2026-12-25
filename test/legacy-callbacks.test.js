"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../");

function peers(t, count) {
  const list = Array.from({ length: count }, () => new RTCPeerConnection());
  t.after(() => {
    for (const peer of list) peer.close();
  });
  return list;
}

// Resolves with the arguments of the callback that ran.
function run(peer, method, ...args) {
  return new Promise((resolve, reject) => {
    const options = method === "createOffer" ? args : [];
    const input = method === "createOffer" ? [] : args;
    const returned = peer[method](
      ...input,
      (...values) => resolve({ success: values }),
      (...values) => resolve({ failure: values }),
      ...options,
    );
    returned.then((value) => assert.equal(value, undefined)).catch(reject);
  });
}

test("peers connect with the legacy callback methods", { timeout: 30_000 }, async (t) => {
  const [a, b] = peers(t, 2);
  const channel = a.createDataChannel("data");
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    from.onicecandidate = async ({ candidate }) => {
      if (!to.remoteDescription)
        await new Promise((resolve) => {
          to.addEventListener("signalingstatechange", resolve, { once: true });
        });
      assert.deepEqual(await run(to, "addIceCandidate", candidate), { success: [] });
    };
  }
  const offer = (await run(a, "createOffer", {})).success[0];
  assert.equal(offer.type, "offer");
  assert.deepEqual(await run(a, "setLocalDescription", offer), { success: [] });
  assert.deepEqual(await run(b, "setRemoteDescription", offer), { success: [] });
  const answer = (await run(b, "createAnswer")).success[0];
  assert.equal(answer.type, "answer");
  assert.deepEqual(await run(b, "setLocalDescription", answer), { success: [] });
  assert.deepEqual(await run(a, "setRemoteDescription", answer), { success: [] });
  if (channel.readyState !== "open") await once(channel, "open");
});

test("the legacy createOffer applies its options", async (t) => {
  const [a, b] = peers(t, 2);
  a.createDataChannel("data");
  await a.setLocalDescription();
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription();
  await a.setRemoteDescription(b.localDescription);
  const { success } = await run(a, "createOffer", { iceRestart: true });
  const ufrag = (sdp) => /^a=ice-ufrag:(\S+)/m.exec(sdp)[1];
  assert.notEqual(ufrag(success[0].sdp), ufrag(a.localDescription.sdp));
});

test("legacy failure callbacks get the error", async (t) => {
  const [peer] = peers(t, 1);
  const sdp = "v=0\r\n";
  const cases = [["createAnswer"], ["setRemoteDescription", { type: "answer", sdp }]];
  cases.push(["addIceCandidate", { candidate: "", sdpMid: "0" }]);
  for (const [method, ...args] of cases) {
    const { failure } = await run(peer, method, ...args);
    assert.equal(failure?.[0].name, "InvalidStateError", method);
  }
  peer.close();
  for (const args of [["createOffer"], ["setLocalDescription", { type: "offer", sdp }], ...cases]) {
    const { failure } = await run(peer, ...args);
    assert.equal(failure?.[0].name, "InvalidStateError", args[0]);
  }
});

test("legacy arguments that cannot be converted reject the promise", async (t) => {
  const [peer] = peers(t, 1);
  const unused = () => assert.fail("a callback ran");
  await assert.rejects(peer.createOffer(unused, null), TypeError);
  await assert.rejects(peer.createAnswer({}, unused), TypeError);
  await assert.rejects(peer.setLocalDescription({}, unused, undefined), TypeError);
  await assert.rejects(peer.setRemoteDescription({ type: "x" }, unused, unused), TypeError);
  await assert.rejects(peer.addIceCandidate(null, "x", unused), TypeError);
});

test("an exception from a legacy callback is uncaught", () => {
  const script = `
    const { RTCPeerConnection } = require(process.argv[1]);
    const peer = new RTCPeerConnection();
    process.on("uncaughtException", (error, origin) => {
      console.log(error.message, origin);
      peer.close();
    });
    peer.createOffer(() => { throw new Error("from callback"); }, () => console.log("failure"));
  `;
  const child = spawnSync(process.execPath, ["-e", script, require.resolve("../")], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(child.stdout, "from callback uncaughtException\n", child.stderr);
  assert.equal(child.status, 0);
});
