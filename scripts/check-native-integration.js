"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const addonPath = path.join(root, "src", "native", "addon.cc");
const cmakePath = path.join(root, "CMakeLists.txt");
const manifestPath = path.join(root, "wpt-manifest.json");

const addon = fs.readFileSync(addonPath, "utf8");
const cmake = fs.readFileSync(cmakePath, "utf8");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

function fail(message) {
  console.error(`Native integration check failed: ${message}`);
  process.exit(1);
}

function requireMatch(name, value, pattern) {
  if (!pattern.test(value)) fail(`${name} is missing`);
}

function forbidMatch(name, value, pattern) {
  const match = pattern.exec(value);
  if (match) fail(`${name} is forbidden: ${match[0]}`);
}

requireMatch("Node-API include", addon, /#include\s+<napi\.h>/);
requireMatch("Node-API module initializer", addon, /\bNODE_API_MODULE\s*\(/);
function nativeFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") {
      files.push(...nativeFiles(file));
    } else if (entry.isFile() && /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp|tpp|m|mm)$/i.test(file)) {
      files.push(file);
    }
  }
  return files;
}

const files = nativeFiles("src");
if (fs.existsSync(path.join(root, "test"))) files.push(...nativeFiles("test"));
const production = [];
for (const file of files.sort()) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  if (file.startsWith("src/native/")) production.push(source);
  forbidMatch(`${file}: direct V8 namespace usage`, source, /\bv8\s*::/);
  forbidMatch(`${file}: direct V8 include`, source, /#\s*include\s+[<"]v8(?:-[^>"]+)?\.h[>"]/);
  forbidMatch(
    `${file}: direct Node addon include`,
    source,
    /#\s*include\s+[<"]node(?:_object_wrap)?\.h[>"]/,
  );
  forbidMatch(`${file}: NAN include`, source, /#\s*include\s+[<"]nan\.h[>"]/i);
  forbidMatch(`${file}: NAN namespace usage`, source, /\bNan\s*::/);
  forbidMatch(
    `${file}: non-Node-API module initializer`,
    source,
    /\bNODE_MODULE(?:_INIT|_CONTEXT_AWARE)?\s*\(/,
  );
  if (file !== "src/native/certificate.cc") {
    forbidMatch(`${file}: direct OpenSSL include`, source, /#\s*include\s+[<"]openssl\//);
  }
}

const bindings = production.join("\n");
requireMatch("typed thread-safe dispatch", bindings, /Napi::TypedThreadSafeFunction</);
requireMatch("nonblocking callback dispatch", bindings, /\.NonBlockingCall\s*\(/);
requireMatch("dispatcher release", bindings, /\.Release\s*\(/);

const cmakePinMatch = /set\s*\(\s*LIBDATACHANNEL_PINNED_COMMIT\s+"([0-9a-f]{40})"/i.exec(cmake);
if (!cmakePinMatch) fail("CMake libdatachannel pin is missing");
const cmakePin = cmakePinMatch[1];
if (cmakePin !== manifest.libdatachannelCommit) {
  fail(
    `CMake libdatachannel pin ${cmakePin} does not match manifest ${manifest.libdatachannelCommit}`,
  );
}

const cmakeRepositoryMatch = /set\s*\(\s*LIBDATACHANNEL_REPOSITORY\s+"([^"]+)"/i.exec(cmake);
if (!cmakeRepositoryMatch) fail("CMake libdatachannel repository is missing");
const cmakeRepository = cmakeRepositoryMatch[1];
if (cmakeRepository !== manifest.libdatachannelRepository) {
  fail(
    `CMake libdatachannel repository ${cmakeRepository} does not match manifest ${manifest.libdatachannelRepository}`,
  );
}

requireMatch(
  "FetchContent libdatachannel fallback",
  cmake,
  /FetchContent_Declare\s*\(\s*libdatachannel_pinned[\s\S]*GIT_TAG\s+"\$\{LIBDATACHANNEL_PINNED_COMMIT\}"/,
);
requireMatch(
  "required submodule selection",
  cmake,
  /GIT_SUBMODULES\s+\$\{LIBDATACHANNEL_REQUIRED_SUBMODULES\}\s*$/m,
);
requireMatch(
  "local and fetched checkout pin verification",
  cmake,
  /verify_libdatachannel_pin\("\$\{LIBDATACHANNEL_RESOLVED_SOURCE_DIR\}"\)/,
);
requireMatch(
  "NO_MEDIA scoped build",
  cmake,
  /set\s*\(\s*NO_MEDIA\s+ON\s+CACHE\s+BOOL\s+""\s+FORCE\s*\)/,
);
requireMatch(
  "NO_WEBSOCKET scoped build",
  cmake,
  /set\s*\(\s*NO_WEBSOCKET\s+ON\s+CACHE\s+BOOL\s+""\s+FORCE\s*\)/,
);
requireMatch("Node-API version definition", cmake, /NAPI_VERSION=\$\{WEBRTC_NODE_NAPI_VERSION\}/);
requireMatch(
  "terminating Worker exception handling",
  cmake,
  /\bNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS\b/,
);
requireMatch("static libdatachannel target", cmake, /LibDataChannel::LibDataChannelStatic/);

const localLibDataChannel = path.join(root, "libdatachannel");
if (fs.existsSync(path.join(localLibDataChannel, ".git"))) {
  const check = spawnSync(
    "cmake",
    [
      `-DLIBDATACHANNEL_RESOLVED_SOURCE_DIR:PATH=${localLibDataChannel}`,
      `-DLIBDATACHANNEL_PINNED_COMMIT=${cmakePin}`,
      "-P",
      "src/native/verify-libdatachannel.cmake",
    ],
    { cwd: root, encoding: "utf8" },
  );
  if (check.status !== 0) fail(check.stderr || check.error?.message);
}

console.log(
  `Native integration verified: ${files.length} native files, Node-API-only addon, TSFN dispatch, libdatachannel ${cmakeRepository}@${cmakePin}`,
);
