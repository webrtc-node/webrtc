"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Every top-level test of the file, so that no scenario can be left out.
function scenarioNames(testFile) {
  const source = fs.readFileSync(testFile, "utf8");
  const names = Array.from(source.matchAll(/^test\(\s*"([^"\\]+)"/gm), ([, name]) => name);
  if (names.length === 0 || names.length !== source.match(/^test\(/gm).length) {
    throw new Error(`Every test in ${testFile} needs a plain string as its name`);
  }
  if (new Set(names).size !== names.length) throw new Error("Scenario names must be unique");
  return names;
}

// Each scenario gets its own process and browser.
function runScenario(testFile, scenario) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-e2e-"));
  const report = path.join(directory, "report.tap");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-force-exit",
        "--test-timeout=120000",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=tap",
        `--test-reporter-destination=${report}`,
        `--test-name-pattern=^${scenario.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
        testFile,
      ],
      { env: process.env, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
    // Node.js also succeeds when no test matches the pattern.
    const passed = Array.from(
      fs.readFileSync(report, "utf8").matchAll(/^ *ok \d+ - (.+)$/gm),
      ([, name]) => name,
    );
    if (passed.filter((name) => name === scenario).length === 1) return 0;
    console.error(`Chrome E2E scenario did not run: ${scenario}`);
    return 1;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const testFile = path.join(__dirname, "chrome.test.js");
  for (const scenario of scenarioNames(testFile)) {
    console.log(`\nChrome E2E scenario: ${scenario}`);
    const status = runScenario(testFile, scenario);
    if (status !== 0) process.exit(status);
  }
}

module.exports = { runScenario, scenarioNames };
