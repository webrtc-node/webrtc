"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { selectJobs, verifyJobs } = require("../../scripts/ci-jobs");

const full = {
  "build-test": true,
  "package-artifact": true,
  "wpt-smoke": true,
  "chrome-e2e": true,
};
const docs = {
  "build-test": false,
  "package-artifact": false,
  "wpt-smoke": false,
  "chrome-e2e": false,
};

test("CI runs all jobs for an unknown base, workflow, build input or runtime change", () => {
  assert.deepEqual(selectJobs(null), full);
  for (const file of [
    ".github/workflows/ci.yml",
    ".github/actions/setup-native-build/action.yml",
    ".github/vcpkg-triplets/arm64-windows-static.cmake",
    "scripts/ci-jobs.js",
    "src/native/addon.cc",
    "src/data-channel.ts",
    "package-lock.json",
    "CMakeLists.txt",
    "vcpkg.json",
  ]) {
    assert.deepEqual(selectJobs([file]), full, file);
  }
});

test("CI combines targeted jobs without expanding documentation-only changes", () => {
  assert.deepEqual(selectJobs(["README.md", "docs/development.md"]), docs);
  assert.deepEqual(selectJobs(["scripts/wpt-sharding.js"]), { ...docs, "wpt-smoke": true });
  assert.deepEqual(selectJobs(["scripts/publish-npm.js", "wpt-manifest.json"]), {
    ...docs,
    "package-artifact": true,
    "wpt-smoke": true,
  });
  assert.deepEqual(selectJobs(["scripts/run-tests.js"]), { ...full, "chrome-e2e": false });
  assert.deepEqual(selectJobs(["test/basic.test.js"]), { ...full, "chrome-e2e": false });
  assert.deepEqual(selectJobs(["test/e2e/run-chrome.js"]), full);
});

function results(plan) {
  const jobs = {
    changes: { result: "success", outputs: { plan: JSON.stringify(plan) } },
    quality: { result: "success" },
    "linux-native": {
      result: plan["build-test"] || plan["wpt-smoke"] || plan["chrome-e2e"] ? "success" : "skipped",
    },
  };
  for (const [name, required] of Object.entries(plan)) {
    jobs[name] = { result: required ? "success" : "skipped" };
  }
  for (const name of ["package-static", "package-debian", "package-host"]) {
    jobs[name] = { result: plan["package-artifact"] ? "success" : "skipped" };
  }
  return jobs;
}

test("Linux addon is required for native and smoke-only checks but skipped for docs", () => {
  for (const file of ["src/data-channel.ts", "wpt-manifest.json", "test/e2e/chrome.test.js"]) {
    const jobs = results(selectJobs([file]));
    verifyJobs(jobs);
    for (const result of ["skipped", "failure", "cancelled"]) {
      jobs["linux-native"].result = result;
      assert.throws(() => verifyJobs(jobs), /linux-native/);
    }
    delete jobs["linux-native"];
    assert.throws(() => verifyJobs(jobs), /linux-native/);
  }
  verifyJobs(results(docs));
});

test("container-only changes require the source package and all three Linux builds", () => {
  const plan = selectJobs(["build-containers/Dockerfile.debian"]);
  assert.deepEqual(plan, { ...docs, "package-artifact": true });
  verifyJobs(results(plan));
  for (const name of ["package-artifact", "package-static", "package-debian", "package-host"]) {
    for (const result of ["skipped", "failure", "cancelled"]) {
      const jobs = results(plan);
      jobs[name].result = result;
      assert.throws(() => verifyJobs(jobs), new RegExp(name));
    }
  }
});

test("the CLI reads NUL-delimited paths and writes the plan consumed by the gate", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-jobs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = require.resolve("../../scripts/ci-jobs");
  for (const [mode, input, expected] of [
    ["all", "", full],
    ["select", "docs/name\nsrc/old.ts\0", docs],
    ["select", "src/old.ts\0docs/old.md\0", full],
    ["select", "scripts/wpt-sharding.js\0", { ...docs, "wpt-smoke": true }],
  ]) {
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    const env = {
      ...process.env,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    };
    execFileSync(process.execPath, [script, mode], { input, env });
    const line = fs.readFileSync(output, "utf8").trim();
    assert.equal(line, `plan=${JSON.stringify(expected)}`);
    const jobs = results(expected);
    jobs.changes.outputs.plan = line.slice("plan=".length);
    execFileSync(process.execPath, [script, "verify"], {
      env: { ...env, JOB_RESULTS: JSON.stringify(jobs) },
    });
  }
});

test("CI allows only planned skips and never ignores a failure or cancellation", () => {
  verifyJobs(results(full));
  verifyJobs(results(docs));
  for (const name of Object.keys(results(full))) {
    const jobs = results(full);
    jobs[name].result = "skipped";
    assert.throws(() => verifyJobs(jobs), new RegExp(name));
  }
  for (const result of ["failure", "cancelled"]) {
    const jobs = results(docs);
    jobs["wpt-smoke"].result = result;
    assert.throws(() => verifyJobs(jobs), /wpt-smoke/);
  }
});

test("CI rejects missing results, incomplete plans and unclassified jobs", () => {
  const jobs = results(docs);
  delete jobs["build-test"];
  assert.throws(() => verifyJobs(jobs), /build-test/);
  assert.throws(() => verifyJobs(results({ ...docs, "build-test": "false" })), /build-test/);
  assert.throws(() => verifyJobs(results({})), /build-test/);
  assert.throws(() => verifyJobs({ ...results(full), extra: { result: "skipped" } }), /extra/);
});
