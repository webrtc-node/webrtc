"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { moduleName, verifyBinaryRequirements } = require("../scripts/prebuild-integrity");

test("the built addon needs nothing beyond the supported operating systems", () => {
  const addon = path.join(__dirname, "..", "build", "Release", moduleName);
  verifyBinaryRequirements(fs.readFileSync(addon));
});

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

test("the native build checks each required submodule against the committed gitlink", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc pins-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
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
  const modules = ["libjuice", "plog", "usrsctp"].map((name) => {
    const dir = path.join(parent, "deps", name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "--quiet", "--template=");
    const expected = commit(dir, `pin ${name}`);
    git(parent, "update-index", "--add", "--cacheinfo", `160000,${expected},deps/${name}`);
    return { name, dir, expected };
  });
  const pin = commit(parent, "record required submodules");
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
  for (const { name, dir, expected } of modules) {
    const other = commit(dir, "different");
    // Staging the new gitlink must not change what the pinned commit requires.
    git(parent, "update-index", "--cacheinfo", `160000,${other},deps/${name}`);
    const drift = verify();
    assert.notEqual(drift.status, 0, name);
    assert.ok(drift.stderr.includes(other) && drift.stderr.includes(expected), drift.stderr);
    git(dir, "update-ref", "HEAD", expected);
    fs.renameSync(dir, `${dir}-missing`);
    const missing = verify();
    assert.notEqual(missing.status, 0, name);
    assert.ok(missing.stderr.includes(`${name} checkout is uninitialized`), missing.stderr);
    fs.renameSync(`${dir}-missing`, dir);
  }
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
  const cmake = path.join(root, "CMakeLists.txt");
  const originalBuild = fs.readFileSync(cmake, "utf8");
  for (const [line, message] of [
    [/^ *GIT_SUBMODULES .+$/m, "required submodule selection"],
    [/^ *verify_libdatachannel_pin\(.+$/m, "checkout pin verification"],
  ]) {
    fs.writeFileSync(cmake, originalBuild.replace(line, ""));
    const result = check();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(message), result.stderr);
  }
  fs.writeFileSync(cmake, originalBuild);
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
