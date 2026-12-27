"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const script = path.resolve(__dirname, "../../scripts/check-addon-linkage.js");
const elf = (name) => ` 0x0000000000000001 (NEEDED)             Shared library: [${name}]`;
const machO = (file) => `\t${file} (compatibility version 1.0.0, current version 1.0.0)`;

test("the linkage check only accepts a readable listing without OpenSSL", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "addon-linkage-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "dependencies");
  const check = (lines) => {
    fs.writeFileSync(file, lines.join("\n"));
    return spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  };

  // The path of the addon itself is not a dependency.
  const title = "build/libssl.dylib/webrtc_node.node:";
  for (const clean of [
    [elf("libstdc++.so.6"), elf("libc.so.6")],
    [title, machO("/usr/lib/libc++.1.dylib"), machO("/usr/lib/libSystem.B.dylib")],
  ]) {
    const { status, stderr } = check(clean);
    assert.equal(status, 0, stderr);
  }
  for (const forbidden of [
    [elf("libcrypto.so.3"), elf("libc.so.6")],
    [elf("libc.so.6"), elf("libssl.so.1.1")],
    [machO("/usr/lib/libSystem.B.dylib"), machO("/opt/homebrew/lib/libcrypto.3.dylib")],
  ]) {
    const { status, stderr } = check(forbidden);
    assert.equal(status, 1);
    assert.match(stderr, /depends on a shared OpenSSL/);
  }
  assert.equal(check(["readelf: Error: Not an ELF file"]).status, 1);
  assert.equal(check([]).status, 1);
  fs.rmSync(file);
  assert.equal(spawnSync(process.execPath, [script, file]).status, 1);
});
