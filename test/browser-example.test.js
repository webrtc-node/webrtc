"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { RTCPeerConnection } = require("..");

async function startExample(t, setup = "") {
  const child = spawn(
    process.execPath,
    ["-e", `${setup}\nrequire("./examples/browser-to-server");`],
    {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, PORT: "0" },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  t.after(() => child.kill());
  const lines = [];
  let received = () => {};
  child.stdout.setEncoding("utf8").on("data", (text) => {
    lines.push(...text.split(/\r?\n/).filter(Boolean));
    received();
  });
  const line = async (index) => {
    while (lines.length <= index) await new Promise((resolve) => (received = resolve));
    return lines[index];
  };
  const url = `${(await line(0)).replace("Open ", "")}/offer`;
  const post = (body, signal = AbortSignal.timeout(15_000)) =>
    fetch(url, { method: "POST", body: JSON.stringify(body), signal });
  return { line, post };
}

// Reports the peers of the example, and never lets them finish gathering.
const STUCK_GATHERING = `
  const { RTCPeerConnection } = require(".");
  const { close, setLocalDescription } = RTCPeerConnection.prototype;
  Object.defineProperty(RTCPeerConnection.prototype, "iceGatheringState", { get: () => "gathering" });
  RTCPeerConnection.prototype.setLocalDescription = function (...args) {
    console.log("answering");
    return setLocalDescription.apply(this, args);
  };
  RTCPeerConnection.prototype.close = function () {
    console.log("closed");
    close.call(this);
  };
`;

function createPeer(t) {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  return peer;
}

test("the browser example answers with every candidate and echoes messages", async (t) => {
  const { post } = await startExample(t);
  const peer = createPeer(t);
  const channel = peer.createDataChannel("game", { ordered: false, maxRetransmits: 0 });
  const opened = once(channel, "open");
  await peer.setLocalDescription();
  const response = await post(peer.localDescription);
  assert.equal(response.status, 200);
  await peer.setRemoteDescription(await response.json());
  await opened;
  const echoed = once(channel, "message");
  channel.send("hello");
  assert.equal((await echoed)[0].data, "hello");
});

test("the browser example rejects offers without a data channel", async (t) => {
  const { post } = await startExample(t);
  const empty = await createPeer(t).createOffer();
  const peer = createPeer(t);
  peer.createDataChannel("rejected");
  const { type, sdp } = await peer.createOffer();
  const rejected = { type, sdp: sdp.replace(/^m=application \d+/m, "m=application 0") };
  for (const offer of [empty, rejected, {}]) {
    const response = await post(offer);
    assert.equal(response.status, 400, JSON.stringify(offer));
  }
});

test("the browser example closes the peer of an abandoned request", async (t) => {
  const { line, post } = await startExample(t, STUCK_GATHERING);
  const peer = createPeer(t);
  peer.createDataChannel("abandoned");
  const controller = new AbortController();
  const response = post(await peer.createOffer(), controller.signal);
  const abandoned = assert.rejects(response, { name: "AbortError" });
  assert.equal(await line(1), "answering");
  controller.abort();
  await abandoned;
  assert.equal(await line(2), "closed");
});

test("the browser example gives up on a browser that never connects", async (t) => {
  const { line, post } = await startExample(
    t,
    `${STUCK_GATHERING}
    // Runs out while the peer gathers. Closing it earlier leaves its promises pending, as in browsers.
    const schedule = setTimeout;
    let giveUp;
    global.setTimeout = (callback, ms, ...args) =>
      ms === 30_000 ? void (giveUp = callback) : schedule(callback, ms, ...args);
    const answer = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = async function (...args) {
      await answer.apply(this, args);
      schedule(giveUp, 1);
    };`,
  );
  const peer = createPeer(t);
  peer.createDataChannel("silent");
  assert.equal((await post(await peer.createOffer())).status, 400);
  assert.equal(await line(2), "closed");
});
