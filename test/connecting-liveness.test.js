"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const packagePath = JSON.stringify(root);

// The child must end by itself. Nothing here adds a timer or calls process.exit().
function run(args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: root, timeout }, (error, stdout, stderr) => {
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

// Prints whether the process stayed up for the unreferenced timer in the script.
const reportExit = `
  const started = Date.now();
  process.on("exit", () => console.log("exit", Date.now() - started >= 1500));`;

test("an idle open connection keeps the process alive until each side closes", async () => {
  const script = `${connect} ${reportExit}
    a.createDataChannel("idle").onopen = () => {
      setTimeout(() => {
        console.log(a.connectionState, b.connectionState);
        a.close();
        b.close();
      }, 1500).unref();
    };
    negotiate();`;
  assert.equal(await run(["-e", script]), "connected connected\nexit true");
});

test("closing one side releases the other when its connection fails", async () => {
  const script = `${connect}
    a.createDataChannel("remote-close").onopen = () => {
      b.onicecandidate = null; // A closed peer rejects candidates.
      a.close();
    };
    b.onconnectionstatechange = () => console.log(b.connectionState);
    negotiate();`;
  assert.match(await run(["-e", script]), /connected\nfailed$/);
});

test("a remote peer that disappears releases the event loop", { timeout: 60000 }, async () => {
  // The answering process is killed, so nothing tells the offerer that it left.
  const script = `
    const { fork } = require("node:child_process");
    const { RTCPeerConnection } = require(${packagePath});
    const peer = new RTCPeerConnection();
    const signal = (target) => (peer.onicecandidate = ({ candidate }) =>
      candidate && target.send({ candidate: candidate.toJSON() }));
    const receive = (target) => target.on("message", async ({ description, candidate }) => {
      if (candidate) return peer.addIceCandidate(candidate);
      await peer.setRemoteDescription(description);
      if (description.type !== "offer") return;
      await peer.setLocalDescription();
      target.send({ description: peer.localDescription.toJSON() });
    });
    if (process.env.ANSWERER) {
      receive(process);
      signal(process);
    } else {
      const child = fork(process.argv[1], { env: { ...process.env, ANSWERER: "1" } });
      receive(child);
      signal(child);
      peer.createDataChannel("abandoned").onopen = () => {
        peer.onicecandidate = null; // Nobody receives them any more.
        child.kill("SIGKILL");
      };
      peer.onconnectionstatechange = () => console.log(peer.connectionState);
      peer.setLocalDescription()
        .then(() => child.send({ description: peer.localDescription.toJSON() }));
    }`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc-liveness-"));
  try {
    const file = path.join(directory, "peer.cjs");
    fs.writeFileSync(file, script);
    assert.match(await run([file], 50000), /^connecting\nconnected\n(?:\w+\n)*failed$/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a rolled-back offer keeps only an existing connection alive", async () => {
  const unconnected = `
    const { RTCPeerConnection } = require(${packagePath});
    const peer = new RTCPeerConnection();
    peer.createDataChannel("rollback");
    peer.setLocalDescription()
      .then(() => peer.setLocalDescription({ type: "rollback" }))
      .then(() => console.log(peer.signalingState));`;
  assert.equal(await run(["-e", unconnected]), "stable");
  const connected = `${connect} ${reportExit}
    a.createDataChannel("rollback").onopen = async () => {
      await a.setLocalDescription();
      await a.setLocalDescription({ type: "rollback" });
      setTimeout(() => {
        console.log(a.signalingState, a.connectionState);
        a.close();
        b.close();
      }, 1500).unref();
    };
    negotiate();`;
  assert.equal(await run(["-e", connected]), "stable connected\nexit true");
});

test("terminating a Worker with an open connection lets the process exit", async () => {
  const worker = `${connect}
    a.createDataChannel("worker").onopen = () =>
      setTimeout(() => require("node:worker_threads").parentPort.postMessage("open"), 100);
    negotiate();`;
  const script = `
    const { Worker } = require("node:worker_threads");
    const worker = new Worker(${JSON.stringify(worker)}, { eval: true });
    worker.on("message", async (state) => {
      console.log(state, await worker.terminate());
    });`;
  assert.equal(await run(["-e", script]), "open 1");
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

test("an unread message does not keep a closed peer alive", async () => {
  const script = `${connect}
    const channel = a.createDataChannel("unread");
    channel.onopen = () => {
      channel.send("nobody listens");
      console.log("sent");
      a.close();
      b.close();
    };
    negotiate();`;
  const started = Date.now();
  assert.equal(await run(["-e", script]), "sent");
  assert.ok(Date.now() - started < 10000);
});
