"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

if (process.platform === "win32") {
  test("Ninja rejects an MSVC target that differs from the requested Windows architecture", () => {
    const result = spawnSync(
      process.execPath,
      [path.join(__dirname, "../src/native/build.js"), "--arch=arm64"],
      {
        env: { ...process.env, CMAKE_GENERATOR: "Ninja Multi-Config", VSCMD_ARG_TGT_ARCH: "x64" },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires an MSVC developer shell targeting arm64/);
  });
}

test("the native build checks libjuice against the committed libdatachannel gitlink", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc pins-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const juice = path.join(parent, "deps", "libjuice");
  // A Git hook may export the caller's repository and index to this process.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = path.join(parent, "empty.gitconfig");
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, env, encoding: "utf8", windowsHide: true },
    ).trim();
  function commit(cwd, message) {
    const tree = git(cwd, "write-tree");
    const id = git(cwd, "commit-tree", tree, "-m", message);
    git(cwd, "update-ref", "HEAD", id);
    return id;
  }

  git(parent, "init", "--quiet", "--template=");
  fs.mkdirSync(juice, { recursive: true });
  git(juice, "init", "--quiet", "--template=");
  const expected = commit(juice, "pinned");
  git(parent, "update-index", "--add", "--cacheinfo", `160000,${expected},deps/libjuice`);
  const pin = commit(parent, "record libjuice");
  const verify = () =>
    spawnSync(
      "cmake",
      [
        `-DLIBDATACHANNEL_RESOLVED_SOURCE_DIR:PATH=${parent}`,
        `-DLIBDATACHANNEL_PINNED_COMMIT=${pin}`,
        "-P",
        path.join(__dirname, "../src/native/verify-libdatachannel.cmake"),
      ],
      { env, encoding: "utf8", windowsHide: true },
    );

  const matching = verify();
  assert.equal(matching.status, 0, matching.stderr);
  const other = commit(juice, "different");
  // Staging the new gitlink must not change what the pinned commit requires.
  git(parent, "update-index", "--cacheinfo", `160000,${other},deps/libjuice`);
  const drift = verify();
  assert.notEqual(drift.status, 0);
  assert.ok(drift.stderr.includes(other) && drift.stderr.includes(expected), drift.stderr);
  fs.rmSync(juice, { recursive: true });
  const missing = verify();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /libjuice checkout is uninitialized/);
});

test("native integration checks cover nested sources, headers and test code", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc native checks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = "scripts/check-native-integration.js";
  for (const name of ["CMakeLists.txt", "wpt-manifest.json", script, "src/native"]) {
    fs.cpSync(path.join(__dirname, "..", name), path.join(root, name), { recursive: true });
  }
  const check = () =>
    spawnSync(process.execPath, [path.join(root, script)], { encoding: "utf8", windowsHide: true });

  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  for (const [file, content] of [
    ["src/native/parts/channel.cpp", "# include <v8.h>"],
    ["src/native/parts/dispatcher.hpp", "v8::Local<Value> value;"],
    ["src/native/certificate.cc", "#include <nan.h>"],
    ["src/native/win_delay_load.cc", "#include <node.h>"],
    ["src/native/other/certificate.cc", "#include <openssl/ssl.h>"],
    ["test/fixtures/native.h", "NODE_MODULE(example, Init)"],
  ]) {
    const target = path.join(root, file);
    const original = fs.existsSync(target) ? fs.readFileSync(target) : null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    const failed = check();
    assert.equal(failed.status, 1, file);
    assert.ok(failed.stderr.includes(file), failed.stderr);
    if (original) fs.writeFileSync(target, original);
    else fs.unlinkSync(target);
  }
});
