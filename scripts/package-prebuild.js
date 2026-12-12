"use strict";

const fs = require("node:fs");
const path = require("node:path");
const libc = require("detect-libc");
const { pipeline } = require("node:stream/promises");
const { createGzip } = require("node:zlib");
const tar = require("tar-stream");
const { moduleName, writeChecksumFile } = require("./prebuild-integrity");

const root = path.resolve(__dirname, "..");
const packageJson = require("../package.json");

function option(name, defaultValue = undefined) {
  const prefix = `--${name}=`;
  const arg = process.argv.slice(2).find((value) => value.startsWith(prefix));
  return arg
    ? arg.slice(prefix.length)
    : process.env[`PREBUILD_${name.toUpperCase()}`] || defaultValue;
}

function fail(message) {
  console.error(`Prebuild package failed: ${message}`);
  process.exit(1);
}

function detectLibcTag(platform) {
  if (platform !== "linux") return null;
  const family = libc.familySync();
  if (family === libc.MUSL) return "musl";
  if (family === libc.GLIBC) return "glibc";
  return option("libc", null);
}

const platform = option("platform", process.platform);
const arch = option("arch", process.arch);
const libcTag = option("libc", detectLibcTag(platform));
const source = path.resolve(option("source", path.join(root, "build", "Release", moduleName)));
const releaseTag = option("tag", `v${packageJson.version}`);

async function main() {
  if (!fs.existsSync(source)) fail(`native addon not found at ${source}`);

  const tuple = [platform, arch, libcTag].filter(Boolean).join("-");
  const artifactDir = path.join(root, "prebuild-artifacts");
  const archiveName = `webrtc-node-${releaseTag}-napi-v8-${tuple}.tar.gz`;
  const archivePath = path.join(artifactDir, archiveName);

  fs.mkdirSync(artifactDir, { recursive: true });
  const pack = tar.pack();
  pack.entry({ name: moduleName, mode: 0o755, mtime: new Date(0) }, fs.readFileSync(source));
  pack.finalize();
  await pipeline(pack, createGzip(), fs.createWriteStream(archivePath));
  const checksumPath = writeChecksumFile(archivePath);

  console.log(`Packaged ${path.relative(root, archivePath).replace(/\\/g, "/")}`);
  console.log(`Checksummed ${path.relative(root, checksumPath).replace(/\\/g, "/")}`);
}

main().catch((error) => fail(error.message || String(error)));
