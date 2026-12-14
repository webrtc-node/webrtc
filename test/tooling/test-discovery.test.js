"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discoverTests } = require("../../scripts/run-tests");

function fixture(t, names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc discovery "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }
  return root;
}

test("discovery sorts nested tests and partitions tooling without fixtures or browser tests", (t) => {
  const root = fixture(t, [
    "z.test.js",
    "tooling/z.test.js",
    "fixtures/child.test.js",
    "nested/fixtures/helper.test.js",
    "e2e/chrome.test.js",
    "node_modules/pkg/example.test.js",
    "nested/a test.test.js",
    "helper.js",
    "A.test.js",
    "tooling/a.test.js",
  ]);
  const native = ["A.test.js", "nested/a test.test.js", "z.test.js"];
  const tooling = ["tooling/a.test.js", "tooling/z.test.js"];
  assert.deepEqual(discoverTests(root, "native"), native);
  assert.deepEqual(discoverTests(root, "tooling"), tooling);
  assert.deepEqual(discoverTests(root, "all"), [...native, ...tooling].sort());
});

test("unknown and empty suites fail instead of falling back to Node's default discovery", (t) => {
  const root = fixture(t, ["fixtures/helper.test.js", "e2e/chrome.test.js"]);
  assert.throws(() => discoverTests(root, "typo"), /Unknown test suite/);
  for (const suite of ["native", "tooling", "all"]) {
    assert.throws(() => discoverTests(root, suite), /No tests found/);
  }
});
