"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const packagePath = JSON.stringify(root);

// The child must end by itself. Nothing here adds a timer or calls process.exit().
function run(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: root, timeout: 20000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Child failed: ${error.message}\n${stderr}`));
      else resolve(stdout.trim());
    });
  });
}

const connect = `
  const { RTCPeerConnection } = require(${packagePath});
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate);
  b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate);
  const negotiate = async () => {
    await a.setLocalDescription();
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription();
    await a.setRemoteDescription(b.localDescription);
  };`;

test("the README quick start delivers its message before the process exits", async () => {
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  const example = /## Quick start\s+```js\r?\n([\s\S]*?)```/.exec(readme)?.[1];
  assert.ok(example, "README.md has no quick start");
  const script = example.replace('require("@webrtc-node/webrtc")', `require(${packagePath})`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(await run(["-e", script]), "bob received: hello from Node.js");
  }
});

test("the backpressure example receives every byte before the process exits", async () => {
  const example = path.join(root, "examples", "backpressure.js");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.match(await run([example]), /^received 64 MiB in /);
  }
});

test("a connected peer that is idle does not keep the process alive", async () => {
  const script = `${connect}
    a.createDataChannel("idle").onopen = () => console.log("open");
    negotiate();`;
  assert.equal(await run(["-e", script]), "open");
});

test("a peer without an answer does not keep the process alive", async () => {
  const script = `
    const { RTCPeerConnection } = require(${packagePath});
    const peer = new RTCPeerConnection();
    peer.createDataChannel("unanswered");
    peer.setLocalDescription().then(() => console.log(peer.signalingState));`;
  assert.equal(await run(["-e", script]), "have-local-offer");
});

test("closing connecting peers releases the event loop", async () => {
  const script = `${connect}
    a.createDataChannel("closed");
    negotiate().then(() => {
      a.close();
      b.close();
      console.log("closed");
    });`;
  const started = Date.now();
  assert.equal(await run(["-e", script]), "closed");
  assert.ok(Date.now() - started < 10000);
});

test("an unread message does not keep the process alive", async () => {
  const script = `${connect}
    const channel = a.createDataChannel("unread");
    channel.onopen = () => {
      channel.send("nobody listens");
      console.log("sent");
    };
    negotiate();`;
  const started = Date.now();
  assert.equal(await run(["-e", script]), "sent");
  assert.ok(Date.now() - started < 10000);
});
