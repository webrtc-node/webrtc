"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");

function benchmark(args, preload) {
  const result = spawnSync(
    process.execPath,
    [...(preload ? ["--require", preload] : []), "scripts/benchmark-compare.js", ...args],
    { cwd: root, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", windowsHide: true },
  );
  assert.ifError(result.error);
  return result;
}

for (const scenario of ["rate", "pingpong"]) {
  test(`the comparison benchmark finishes the ${scenario} scenario`, () => {
    const { status, stdout, stderr } = benchmark([`--scenario=${scenario}`, "--messages=20"]);
    assert.equal(status, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.messages, 20);
    for (const [name, value] of Object.entries(result)) {
      if (typeof value === "number") assert.ok(Number.isFinite(value), name);
    }
  });
}

test("the comparison benchmark rejects counts and sizes that it cannot measure", () => {
  for (const option of [
    "--messages=0",
    "--messages=1.5",
    "--messages=x",
    "--size=0",
    "--size=1e9",
  ]) {
    const { status, stderr } = benchmark([option]);
    assert.equal(status, 1, option);
    assert.match(stderr, /must be an integer from 1 to/, option);
  }
});

test("the comparison benchmark fails when the receiver exits or stalls", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-compare-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Also loaded by the receiver, because fork() passes the Node.js options on.
  const preload = path.join(directory, "receiver.js");
  for (const [behavior, message] of [
    ["process.exit(3)", /The receiver exited while connecting \(3\)/],
    ["for (;;);", /No progress for .* while connecting/],
  ]) {
    fs.writeFileSync(
      preload,
      `if (process.env.BENCHMARK_COMPARE_ROLE === "receiver") {
        process.once("message", () => { ${behavior} });
      } else {
        const schedule = setTimeout;
        global.setTimeout = (callback, ms, ...args) =>
          schedule(callback, Math.min(ms, 2000), ...args);
      }`,
    );
    const { status, stderr } = benchmark(["--messages=20"], preload);
    assert.equal(status, 1);
    assert.match(stderr, message);
  }
});
