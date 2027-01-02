"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function discoverTests(root, suite) {
  if (!["all", "native", "tooling"].includes(suite)) {
    throw new Error(`Unknown test suite: ${suite}`);
  }
  const files = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const file = path.posix.join(directory, entry.name);
      if (!directory && suite === "tooling" && file !== "tooling") continue;
      if (suite === "native" && file === "tooling") continue;
      if (entry.isDirectory()) {
        if (["fixtures", "e2e", "node_modules"].includes(entry.name)) continue;
        visit(file);
      } else if (entry.isFile() && file.endsWith(".test.js")) {
        files.push(file);
      }
    }
  }
  visit("");
  if (!files.length) throw new Error(`No tests found for ${suite}`);
  return files.sort();
}

if (require.main === module) {
  const root = path.resolve(__dirname, "../test");
  const files = discoverTests(root, process.argv[2]);
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      // Node.js 20 and 22 apply this to a whole file, newer versions to each test.
      "--test-timeout=180000",
      ...process.argv.slice(3),
      ...files.map((file) => path.join(root, file)),
    ],
    { stdio: "inherit", windowsHide: true },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

module.exports = { discoverTests };
