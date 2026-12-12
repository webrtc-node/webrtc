"use strict";

const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const { smokeTests } = require("../wpt-manifest.json");
if (!smokeTests.length) throw new Error("WPT smoke selection is empty");
const selectors = smokeTests.map(({ file, name }) => `${file}#${name}`);

const result = spawnSync(
  process.execPath,
  [path.join(__dirname, "run-wpt-subset.js"), ...selectors],
  {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  },
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if (result.signal) {
  console.error(`WPT smoke terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
