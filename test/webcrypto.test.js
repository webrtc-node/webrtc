"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

test("a WebCrypto job survives peer connection calls made while it runs", () => {
  const fixture = path.join(__dirname, "fixtures", "webcrypto-while-connecting.js");
  const { status, stderr } = spawnSync(process.execPath, [fixture], {
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(status, 0, stderr);
});
