"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

function runExample(setup = "", name = "datachannel") {
  const result = spawnSync(process.execPath, ["-e", `${setup}\nrequire("./examples/${name}");`], {
    cwd: path.resolve(__dirname, ".."),
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}

test("the install example exits successfully only after a round trip", () => {
  const result = runExample();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /pc2 received: hello from Node\r?\npc1 received: echo: hello from Node/,
  );
});

test("the install example keeps an idle process alive until its deadline", () => {
  const result = runExample(`
    const { RTCPeerConnection } = require(".");
    RTCPeerConnection.prototype.createOffer = () => new Promise(() => {});
    const schedule = setTimeout;
    global.setTimeout = (callback, ms, ...args) => schedule(callback, Math.min(ms, 20), ...args);
  `);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Timed out waiting for data-channel echo/);
});

test("the install example rejects an incorrect echo", () => {
  const result = runExample(`
    const { RTCDataChannel } = require(".");
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      return send.call(this, data.startsWith("echo:") ? "wrong" : data);
    };
  `);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Unexpected data-channel echo/);
});

// Without a route, the examples used to end with success.
for (const name of ["backpressure", "two-processes"]) {
  test(`the ${name} example fails when nothing is delivered`, () => {
    const result = runExample(
      `
      const { RTCPeerConnection } = require(".");
      RTCPeerConnection.prototype.addIceCandidate = async () => {};
      RTCPeerConnection.prototype.setRemoteDescription = async () => {};
      const schedule = setTimeout;
      global.setTimeout = (callback, ms, ...args) => schedule(callback, Math.min(ms, 500), ...args);
    `,
      name,
    );
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Timed out/);
  });
}
