"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { currentTarget, PREBUILT_TARGETS, platformPackageName } = require("../dist/native/target");

const root = path.resolve(__dirname, "..");
const { version } = require("../package.json");
const builtAddon = path.join(root, "build", "Release", "webrtc_node.node");

function removeLayout(project, addons) {
  if (process.platform === "win32") {
    // A reader can keep an unlinked .node file pending deletion on Windows.
    // Move each copy beside the temporary tree so its parents can be removed.
    for (const [index, addon] of addons.entries()) {
      const detached = `${project}-${index}.node`;
      fs.renameSync(addon, detached);
      fs.unlinkSync(detached);
    }
  }
  fs.rmSync(project, { recursive: true, force: true });
}

// Lays out node_modules as a package manager would after installing the main
// package and, optionally, its platform package.
function installedLayout(t, platformVersion) {
  const project = fs.mkdtempSync(path.join(root, "build", "loader-test-"));
  const addons = [];
  t.after(() => removeLayout(project, addons));
  function copyAddon(directory) {
    const file = path.join(directory, "webrtc_node.node");
    fs.copyFileSync(builtAddon, file);
    addons.push(file);
  }
  const main = path.join(project, "node_modules", "@webrtc-node", "webrtc");
  const compiled = path.join("dist", "native");
  fs.mkdirSync(path.join(main, compiled), { recursive: true });
  for (const file of ["load.js", "target.js"]) {
    fs.copyFileSync(path.join(root, compiled, file), path.join(main, compiled, file));
  }
  fs.writeFileSync(
    path.join(main, "package.json"),
    JSON.stringify({ name: "@webrtc-node/webrtc", version }),
  );
  const name = platformPackageName(currentTarget());
  if (platformVersion) {
    const platform = path.join(project, "node_modules", ...name.split("/"));
    fs.mkdirSync(platform, { recursive: true });
    copyAddon(platform);
    fs.writeFileSync(
      path.join(platform, "package.json"),
      JSON.stringify({ name, version: platformVersion }),
    );
  }
  return { main, loader: path.join(main, "dist", "native", "load.js"), name, copyAddon };
}

function load(loader, override = "") {
  return spawnSync(
    process.execPath,
    [
      "-e",
      `const native = require(${JSON.stringify(loader)}).loadNative(); console.log(typeof native.generateCertificate);`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, WEBRTC_NODE_NATIVE_PATH: override },
      windowsHide: true,
    },
  );
}

test("the loader uses the platform package that matches the main package version", (t) => {
  const { loader } = installedLayout(t, version);
  const result = load(loader);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
});

test("the loader rejects a platform package with a different version", (t) => {
  const { loader, name } = installedLayout(t, "0.0.0-mismatch");
  const result = load(loader);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`${name}@0\\.0\\.0-mismatch does not match`));
});

test("an override or local build takes precedence over a stale platform package", (t) => {
  const { main, loader, copyAddon } = installedLayout(t, "0.0.0-mismatch");
  const overridden = load(loader, builtAddon);
  assert.equal(overridden.status, 0, overridden.stderr);
  const release = path.join(main, "build", "Release");
  fs.mkdirSync(release, { recursive: true });
  copyAddon(release);
  const local = load(loader);
  assert.equal(local.status, 0, local.stderr);
});

test("an override that does not exist is an error, and an empty one is ignored", (t) => {
  const { main, loader } = installedLayout(t, version);
  const missing = path.join(main, "missing.node");
  const result = load(loader, missing);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(`WEBRTC_NODE_NATIVE_PATH names ${missing}`), result.stderr);
  assert.equal(load(loader, "").status, 0);
});

test("loader fixture cleanup removes the layout with an addon reader still open", () => {
  const project = fs.mkdtempSync(path.join(root, "build", "loader-test-"));
  const file = path.join(project, "webrtc_node.node");
  fs.writeFileSync(file, "fixture");
  const reader = fs.openSync(file, "r");
  try {
    removeLayout(project, [file]);
    assert.equal(fs.existsSync(project), false);
    assert.equal(fs.readFileSync(reader, "utf8"), "fixture");
  } finally {
    fs.closeSync(reader);
  }
  assert.equal(fs.existsSync(`${project}-0.node`), false);
});

test("a missing platform package names the optional dependency to install", (t) => {
  const { loader, name } = installedLayout(t, null);
  const result = load(loader);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No native addon found/);
  assert.ok(result.stderr.includes(name), result.stderr);
  assert.match(result.stderr, /mark @webrtc-node\/webrtc as external/);
});

test("a binary installed for another platform is named", (t) => {
  const { main, loader, name } = installedLayout(t, null);
  const other = PREBUILT_TARGETS.map((entry) => platformPackageName(entry.target)).find(
    (candidate) => candidate !== name,
  );
  const directory = path.join(main, "..", "..", ...other.split("/"));
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: other, version }));
  const result = load(loader);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(`Found ${other}, installed for another platform`));
  assert.ok(result.stderr.includes(`adds ${name}`), result.stderr);
});

test("a platform without a prebuilt binary is told to build one", (t) => {
  const { loader } = installedLayout(t, null);
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `Object.defineProperty(process, "arch", { value: "s390x" });
      require(${JSON.stringify(loader)}).loadNative();`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, WEBRTC_NODE_NATIVE_PATH: "" },
      windowsHide: true,
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No prebuilt binary is published for \S*s390x/);
});

test("loading the package does not load node:crypto", () => {
  // It adds milliseconds to every start, and most connections never need it.
  const file = path.join(fs.mkdtempSync(path.join(root, "build", "load-test-")), "load.js");
  fs.writeFileSync(
    file,
    `require(process.argv[2]);
    process.exitCode = process.moduleLoadList.includes("NativeModule crypto") ? 1 : 0;`,
  );
  try {
    const { status, stderr } = spawnSync(process.execPath, [file, root], { encoding: "utf8" });
    assert.equal(status, 0, stderr);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});
