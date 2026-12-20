"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { wptCommit } = require("../wpt-manifest.json");
const root = path.resolve(__dirname, "..");

function probe(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    timeout: 10000,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function supportedCMake(output) {
  const match = /^cmake version (\d+)\.(\d+)/.exec(output ?? "");
  return Boolean(
    match && (Number(match[1]) > 3 || (Number(match[1]) === 3 && Number(match[2]) >= 21)),
  );
}

function compilerAvailable() {
  if (process.platform !== "win32") return probe(process.env.CXX || "c++", ["--version"]) !== null;
  if (probe("where.exe", ["cl.exe"])) return true;
  const installer = path.join(
    process.env["ProgramFiles(x86)"] || "",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  const tools = process.arch === "arm64" ? "ARM64" : "x86.x64";
  return Boolean(
    probe(installer, [
      "-latest",
      "-products",
      "*",
      "-requires",
      `Microsoft.VisualStudio.Component.VC.Tools.${tools}`,
      "-property",
      "installationPath",
    ]),
  );
}

function inspectCheckout(dir, revision) {
  if (!fs.existsSync(path.join(dir, ".git"))) return "missing";
  return probe("git", ["rev-parse", "HEAD"], dir) === revision ? "ready" : "different revision";
}

function doctor() {
  let failures = 0;
  function report(ok, label, fix, optional = false) {
    const status = ok ? "ok" : optional ? "info" : "missing";
    console.log(`[${status}] ${label}${ok ? "" : ` — ${fix}`}`);
    if (!ok && !optional) failures++;
  }
  report(
    Number(process.versions.node.split(".")[0]) >= 20 && Number(process.versions.napi) >= 8,
    `Node ${process.version} on ${process.platform}-${process.arch}, Node-API ${process.versions.napi}`,
    "Use Node 20 or newer with Node-API 8 support.",
  );
  report(Boolean(probe("git", ["--version"])), "Git", "Install Git and add it to PATH.");
  report(
    supportedCMake(probe("cmake", ["--version"])),
    "CMake 3.21+",
    "Install CMake 3.21 or newer.",
  );
  report(
    compilerAvailable(),
    "C++ toolchain",
    "Install the C++ compiler described in docs/development.md.",
  );
  const missing = Object.keys(require("../package.json").devDependencies).filter(
    (name) => !fs.existsSync(path.join(root, "node_modules", name, "package.json")),
  );
  report(!missing.length, "Development packages", `Run npm ci to install ${missing.join(", ")}.`);
  const cmake = fs.readFileSync(path.join(root, "CMakeLists.txt"), "utf8");
  const pin = /set\(LIBDATACHANNEL_PINNED_COMMIT "([a-f0-9]{40})"/.exec(cmake)?.[1];
  const cacheFile = path.join(root, "build", "CMakeCache.txt");
  const cache = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, "utf8") : "";
  const configured = /^LIBDATACHANNEL_SOURCE_DIR:PATH=(.+)$/m.exec(cache)?.[1];
  const fetched = path.join(root, "build", "_deps", "libdatachannel_pinned-src");
  let local = configured || path.join(root, "libdatachannel");
  if (!fs.existsSync(path.join(local, "CMakeLists.txt")) && fs.existsSync(fetched)) local = fetched;
  const dep = inspectCheckout(local, pin);
  report(
    dep === "ready",
    "Pinned libdatachannel checkout",
    dep === "missing"
      ? "CMake fetches the pin when no local source is present."
      : "Check the pinned revision before building.",
    !fs.existsSync(path.join(local, "CMakeLists.txt")),
  );
  const include = /^OPENSSL_INCLUDE_DIR:PATH=(.+)$/m.exec(cache)?.[1];
  if (include) {
    report(
      fs.existsSync(path.join(include, "openssl", "ssl.h")),
      "Configured OpenSSL headers",
      "Check the OpenSSL installation used by CMake.",
    );
  } else {
    report(false, "OpenSSL headers", "CMake checks these during configuration.", true);
  }
  const wpt = inspectCheckout(
    path.resolve(process.env.WPT_DIR || path.join(root, "wpt")),
    process.env.WPT_COMMIT || wptCommit,
  );
  report(wpt === "ready", "WPT checkout", `${wpt}. See npm run wpt:ensure.`, true);
  report(
    fs.existsSync(path.join(root, "build", "Release", "webrtc_node.node")),
    "Local release addon",
    "Run npm run build before native tests.",
    true,
  );
  return failures ? 1 : 0;
}

if (require.main === module) process.exitCode = doctor();
module.exports = { supportedCMake, inspectCheckout };
