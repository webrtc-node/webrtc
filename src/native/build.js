"use strict";

const { execFileSync } = require("node:child_process");
const { availableParallelism } = require("node:os");
const headers = require("node-api-headers");

const configure = [
  "-S",
  ".",
  "-B",
  "build",
  // Refresh the repository and pin on incremental builds. Explicit --CD options follow.
  "-ULIBDATACHANNEL_REPOSITORY",
  "-ULIBDATACHANNEL_PINNED_COMMIT",
  "-DCMAKE_BUILD_TYPE=Release",
  `-DNODE_API_INCLUDE_DIR:PATH=${headers.include_dir}`,
  `-DNODE_ADDON_API_DIR:PATH=${require("node:path").resolve(require("node-addon-api").include_dir)}`,
];
let arch = process.arch;
let dependenciesOnly = false;
// Keep the architecture and CMake options used by the release and diagnostic jobs.
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--arch=")) arch = arg.slice(7);
  else if (arg === "--dependencies-only") dependenciesOnly = true;
  else if (arg.startsWith("--CD")) configure.push(`-D${arg.slice(4)}`);
  else throw new Error(`Unknown build option: ${arg}`);
}
if (process.platform === "win32") {
  if (!["arm64", "x64"].includes(arch)) throw new Error(`Unsupported Windows arch: ${arch}`);
  if (process.env.CMAKE_GENERATOR === "Ninja Multi-Config") {
    // Ninja inherits the target from the developer shell and rejects CMake's -A.
    if (process.env.VSCMD_ARG_TGT_ARCH?.toLowerCase() !== arch) {
      throw new Error(`Ninja Multi-Config requires an MSVC developer shell targeting ${arch}`);
    }
  } else {
    configure.push("-A", arch === "arm64" ? "ARM64" : "x64");
  }
  configure.push(`-DNODE_API_DEF:FILEPATH=${headers.def_paths.node_api_def}`);
} else if (process.platform === "darwin") {
  configure.push(`-DCMAKE_OSX_ARCHITECTURES=${arch === "x64" ? "x86_64" : arch}`);
} else if (arch !== process.arch) {
  throw new Error(`Expected native architecture ${process.arch}, got ${arch}`);
}

const jobs = process.env.CMAKE_BUILD_PARALLEL_LEVEL || String(Math.min(availableParallelism(), 8));
execFileSync("cmake", configure, { stdio: "inherit" });
const build = ["--build", "build", "--config", "Release", "--parallel", jobs];
// CodeQL starts tracing after the pinned dependency and its transitive targets are built.
if (dependenciesOnly) build.push("--target", "datachannel-static");
execFileSync("cmake", build, { stdio: "inherit" });
