"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const EXIT_COUNT = 10;

// Node.js can abort on Windows when V8 frees buffers of an addon while the process exits.
test("a process exits cleanly while V8 frees large received messages", { timeout: 40000 }, () => {
  const fixture = path.join(__dirname, "fixtures", "exit-during-sweep.js");
  for (let index = 0; index < EXIT_COUNT; index++) {
    const child = spawnSync(process.execPath, ["--expose-gc", fixture], {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
  }
});
