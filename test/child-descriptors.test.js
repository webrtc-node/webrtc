"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const dgram = require("node:dgram");
const { once } = require("node:events");
const fs = require("node:fs");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("..");

function descriptorsOfChild() {
  const script = `
    const fs = require("node:fs");
    const links = [];
    for (const fd of fs.readdirSync("/proc/self/fd")) {
      try { links.push(fs.readlinkSync("/proc/self/fd/" + fd)); } catch {}
    }
    console.log(JSON.stringify(links));`;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }));
}

function descriptorsOfThisProcess() {
  const links = new Set();
  for (const fd of fs.readdirSync("/proc/self/fd")) {
    try {
      links.add(fs.readlinkSync(`/proc/self/fd/${fd}`));
    } catch {}
  }
  return links;
}

test("child processes do not inherit the sockets of a peer", async (t) => {
  if (process.platform !== "linux") {
    t.skip("descriptors are read from /proc on Linux only");
    return;
  }
  const before = descriptorsOfThisProcess();
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  peer.createDataChannel("descriptors");
  const gathering = once(peer, "icegatheringstatechange");
  await peer.setLocalDescription();
  await gathering;

  const added = [...descriptorsOfThisProcess()].filter((link) => !before.has(link));
  assert.ok(
    added.some((link) => link.startsWith("socket:")),
    "no socket was opened",
  );
  const isIdentified = (link) => /^(socket|pipe):/.test(link);
  const inherited = descriptorsOfChild().filter(
    (link) => isIdentified(link) && added.includes(link),
  );
  assert.deepEqual(inherited, []);
});

async function isPortFree(port) {
  // Windows lets a socket for one IP version share the port of a socket for both.
  const kinds = [{ type: "udp4" }, { type: "udp6", ipv6Only: true }, { type: "udp6" }];
  for (const kind of kinds) {
    const socket = dgram.createSocket(kind);
    try {
      socket.bind({ port, exclusive: true });
      await once(socket, "listening");
    } catch (error) {
      if (error.code === "EADDRINUSE") return false;
      // The system has no IPv6.
      if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code)) throw error;
    } finally {
      socket.close();
    }
  }
  return true;
}

test("a child process does not keep the port of a closed peer in use", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  peer.createDataChannel("port");
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  const port = Number(
    /^a=candidate:\S+ 1 UDP \d+ \S+ (\d+) typ host/im.exec(peer.localDescription.sdp)[1],
  );
  assert.equal(await isPortFree(port), false);

  const child = spawn(
    process.execPath,
    ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
    {
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  t.after(() => child.kill());
  await once(child.stdout, "data");
  peer.close();
  const deadline = Date.now() + 10000;
  let free = await isPortFree(port);
  while (!free && Date.now() < deadline) {
    await delay(50);
    free = await isPortFree(port);
  }
  assert.ok(free, "the child process keeps the port in use");
});
