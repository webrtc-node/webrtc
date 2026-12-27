"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { runScenario, scenarioNames } = require("../e2e/run-chrome");

function fixture(t, source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "run-chrome-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "fixture.test.js");
  fs.writeFileSync(file, `const test = require("node:test");\n${source}`);
  return file;
}

test("a Chrome scenario has to run and pass", (t) => {
  const file = fixture(
    t,
    `test("passes (a+b)", () => {});
test("skipped", { skip: true }, () => {});
test("fails", () => { throw new Error("expected by this test"); });`,
  );
  // The runner of these tests must not take over the inner one.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  });
  assert.deepEqual(scenarioNames(file), ["passes (a+b)", "skipped", "fails"]);
  assert.equal(runScenario(file, "passes (a+b)"), 0);
  for (const name of ["skipped", "fails", "unknown", "passes"]) {
    assert.equal(runScenario(file, name), 1, name);
  }
});

test("scenario names that the runner cannot read are an error", (t) => {
  for (const source of [
    "test(`template`, () => {});",
    'test("same", () => {});\ntest("same", () => {});',
    "",
  ]) {
    assert.throws(() => scenarioNames(fixture(t, source)), Error, source);
  }
});

test("the runner knows every Chrome scenario", () => {
  const names = scenarioNames(path.resolve(__dirname, "../e2e/chrome.test.js"));
  assert.ok(names.includes("Chrome closure propagates to Node"));
  assert.ok(
    names.includes("a page with audio and data connects through the candidates of either peer"),
  );
});
