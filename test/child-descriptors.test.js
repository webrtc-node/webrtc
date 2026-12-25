"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const test = require("node:test");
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
