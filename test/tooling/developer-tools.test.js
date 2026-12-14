"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { supportedCMake, inspectCheckout } = require("../../scripts/doctor");
const { changedPaths, verificationSteps, runSteps } = require("../../scripts/verify");

test("doctor rejects missing and outdated CMake and does not create checkouts", (t) => {
  for (const value of [null, "", "cmake version 2.32", "cmake version 3.20.9"])
    assert.equal(supportedCMake(value), false);
  for (const value of ["cmake version 3.21.0", "cmake version 4.0.0"])
    assert.equal(supportedCMake(value), true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(inspectCheckout(root, "absent"), "missing");
  assert.deepEqual(fs.readdirSync(root), []);
});

test("changed verification keeps native, WPT and interoperability coverage", () => {
  const full = verificationSteps("full");
  const fast = verificationSteps("--fast");
  assert.deepEqual(fast, ["check", "types:check", "test:tooling"]);
  assert.deepEqual(verificationSteps("--changed", null), full);
  assert.deepEqual(verificationSteps("--changed", ["docs/README.md"]), fast);
  assert.deepEqual(verificationSteps("--changed", ["src/channel/send.ts"]), full);
  assert.deepEqual(verificationSteps("--changed", [".github/workflows/ci.yml"]), full);
  const wpt = verificationSteps("--changed", ["scripts/run-wpt-subset.js"]);
  assert.ok(wpt.indexOf("build") >= 0 && wpt.indexOf("build") < wpt.indexOf("wpt:smoke"));
  assert.ok(wpt.includes("wpt:smoke:check"));
  assert.ok(
    full.includes("test:native") &&
      full.includes("e2e:chrome") &&
      full.includes("prebuild:install"),
  );
  assert.equal(full.includes("wpt:test:sharded"), false);
  assert.throws(() => verificationSteps("--unknown"));
});

test("changed paths account for renames, staged and untracked files and missing comparisons", () => {
  const spawn = (command, args) => {
    assert.equal(command, "git");
    if (args[0] === "merge-base") return { status: 0, stdout: "abc123\n" };
    assert.ok(args.includes("-z"));
    if (args[0] === "ls-files") return { status: 0, stdout: "test/a test.js\0" };
    assert.ok(args.includes("--no-renames") && args.includes("abc123"));
    return {
      status: 0,
      stdout: args.includes("--cached") ? "src/staged.ts\0" : "src/new.ts\0src/old.ts\0",
    };
  };
  assert.deepEqual(changedPaths(".", spawn), [
    "src/new.ts",
    "src/old.ts",
    "src/staged.ts",
    "test/a test.js",
  ]);
  assert.equal(
    changedPaths(".", () => ({ status: 128 })),
    null,
  );
  assert.equal(
    changedPaths(".", (command, args) =>
      args[0] === "ls-files" ? { status: 1 } : spawn(command, args),
    ),
    null,
  );
});

test("verification stops at the first error and never repeats a step", () => {
  const ran = [];
  assert.equal(
    runSteps(["first", "second", "third"], (step) => {
      ran.push(step);
      return { status: step === "first" ? 0 : 17 };
    }),
    17,
  );
  assert.deepEqual(ran, ["first", "second"]);
  assert.equal(
    runSteps(["signal"], () => ({ status: null })),
    1,
  );
  assert.throws(
    () => runSteps(["missing"], () => ({ error: new Error("no runner") })),
    /no runner/,
  );
});
