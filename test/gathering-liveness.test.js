"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const dgram = require("node:dgram");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");

const packagePath = JSON.stringify(path.resolve(__dirname, ".."));

// Gathering stays in progress until this server answers, or while it never does.
async function stunServer(t, { answers }) {
  const socket = dgram.createSocket("udp4");
  t.after(() => socket.close());
  socket.on("message", (request, { address, port }) => {
    if (!answers) return;
    const response = Buffer.alloc(32);
    response.writeUInt16BE(0x0101, 0); // Binding success
    response.writeUInt16BE(12, 2);
    request.copy(response, 4, 4, 20); // Magic cookie and transaction ID
    response.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
    response.writeUInt16BE(8, 22);
    response.writeUInt16BE(1, 24); // IPv4
    response.writeUInt16BE(port ^ 0x2112, 26);
    for (const [index, byte] of address.split(".").entries()) {
      response[28 + index] = Number(byte) ^ request[4 + index];
    }
    setTimeout(() => socket.send(response, port, address, () => {}), 300);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  return `stun:127.0.0.1:${socket.address().port}`;
}

// The child must end by itself, so it never calls process.exit().
function run(url, body) {
  const script = `
    const { once } = require("node:events");
    const { RTCPeerConnection } = require(${packagePath});
    (async () => {
      const peer = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(url)} }] });
      peer.createDataChannel("gathering");
      ${body}
    })();`;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["-e", script], { timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Child failed: ${error.message}\n${stderr}`));
      else resolve(stdout.trim());
    });
  });
}

test("a pending gathering keeps the process alive until it completes", async (t) => {
  const url = await stunServer(t, { answers: true });
  const output = await run(
    url,
    `await peer.setLocalDescription();
    while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
    console.log(peer.iceGatheringState);`,
  );
  assert.equal(output, "complete");
});

test("closing a gathering peer or never gathering lets the process exit", async (t) => {
  const url = await stunServer(t, { answers: false });
  const output = await run(
    url,
    `const idle = new RTCPeerConnection();
    idle.onicecandidate = () => {};
    await idle.createOffer();
    await peer.setLocalDescription();
    while (peer.iceGatheringState !== "gathering") await once(peer, "icegatheringstatechange");
    peer.close();
    console.log("closed");`,
  );
  assert.equal(output, "closed");
});

test("a peer without a free socket ends gathering, fails and lets the process exit", {
  skip: process.platform === "win32" && "requires a file descriptor limit",
}, async () => {
  const script = `
      const fs = require("node:fs");
      const { RTCPeerConnection } = require(${packagePath});
      (async () => {
        // Start the shared native threads before the descriptors run out.
        const first = new RTCPeerConnection();
        first.createDataChannel("first");
        await first.setLocalDescription();
        await new Promise((resolve) => setImmediate(resolve));
        const peer = new RTCPeerConnection();
        const events = [];
        peer.onicecandidate = ({ candidate }) => events.push(candidate ? "candidate" : "null");
        peer.onicegatheringstatechange = () => events.push(peer.iceGatheringState);
        peer.oniceconnectionstatechange = () => events.push(peer.iceConnectionState);
        peer.onconnectionstatechange = () => {
          events.push(peer.connectionState);
          first.close();
          fs.writeSync(1, events.join(" "));
        };
        peer.createDataChannel("no-socket");
        try {
          for (;;) fs.openSync("/dev/null");
        } catch {}
        await peer.setLocalDescription();
      })();`;
  const output = await new Promise((resolve, reject) => {
    execFile(
      "/bin/sh",
      ["-c", 'ulimit -n 256 && exec "$TEST_NODE" -e "$TEST_SCRIPT"'],
      {
        env: { ...process.env, TEST_NODE: process.execPath, TEST_SCRIPT: script },
        timeout: 15000,
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`Child failed: ${error.message}\n${stdout}${stderr}`));
        else resolve(stdout);
      },
    );
  });
  // The first candidate is the end-of-candidates marker of this generation.
  assert.equal(output, "gathering candidate complete null failed failed");
});
