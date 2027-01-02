"use strict";

// Publishes the platform packages under npm-packages/ and then the main
// package, so the main package never points at a missing binary.
//
//   node scripts/publish-npm.js [--tag=latest] [--dry-run [--ignore-mismatch]]
//
// Run `platform-packages.js pack` and `link` first. A version already on the
// registry is skipped when its tarball matches the local one and is an error
// when it differs, so a failed release can be rerun without republishing.
// Every package is checked before anything is published. --ignore-mismatch
// turns a mismatch into a warning for dry runs of an already released version.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { PREBUILT_TARGETS, platformPackageName } = require("../dist/native/target");
const { moduleName, noticesName } = require("./prebuild-integrity");

const root = path.resolve(__dirname, "..");
const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    "ignore-mismatch": { type: "boolean", default: false },
    tag: { type: "string", default: "latest" },
    packages: { type: "string", default: path.join(root, "npm-packages") },
    registry: { type: "string", default: "https://registry.npmjs.org" },
  },
});
const dryRun = values["dry-run"];
if (values["ignore-mismatch"] && !dryRun) throw new Error("--ignore-mismatch requires --dry-run");
// npm prefers a registry configured for the scope over --registry, so set both.
const registry = new URL(values.registry).href.replace(/\/*$/, "/");
const registryArgs = [`--registry=${registry}`, `--@webrtc-node:registry=${registry}`];
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function runNpm(args, options = {}) {
  return execFileSync(npm, args, {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
}

function packedFiles(manifest) {
  const entries = [manifest.main, manifest.types, ...(manifest.files ?? [])];
  const collect = (value) => {
    if (typeof value === "string") entries.push(value);
    else Object.values(value ?? {}).forEach(collect);
  };
  collect(manifest.exports);
  return entries.filter(Boolean).map((entry) => path.posix.normalize(entry));
}

// Installs load what the manifest names, so all of it has to be in the tarball.
function localShasum(directory) {
  // Scripts are skipped so lifecycle output cannot mix into the JSON; the
  // release job has already built dist/.
  const [entry] = JSON.parse(
    runNpm(["pack", directory, "--dry-run", "--json", "--ignore-scripts"]),
  );
  const packed = entry.files.filter(({ size }) => size > 0).map((file) => file.path);
  const missing = packedFiles(readManifest(directory)).filter(
    (name) => !packed.some((file) => file === name || file.startsWith(`${name}/`)),
  );
  if (missing.length > 0) {
    throw new Error(`${entry.name} would be published without ${missing.join(", ")}`);
  }
  return entry.shasum;
}

async function remoteShasum(name, version) {
  const url = `${registry}${encodeURIComponent(name)}/${version}`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${name}@${version}: registry returned ${response.status}`);
  return (await response.json()).dist.shasum;
}

const readManifest = (directory) =>
  JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));

// A stale, missing or extra platform package would leave some users without a
// binary, so the set has to match this release before the registry is contacted.
function platformPackages() {
  const packages = path.resolve(values.packages);
  const { version, optionalDependencies } = readManifest(root);
  if (!optionalDependencies) {
    throw new Error("package.json has no optionalDependencies; run platform-packages.js link");
  }
  const targets = PREBUILT_TARGETS.map(({ target }) => target).sort();
  const directories = fs
    .readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const missing = targets.filter((target) => !directories.includes(target));
  const unexpected = directories.filter((name) => !targets.includes(name));
  if (missing.length > 0) throw new Error(`missing platform packages: ${missing.join(", ")}`);
  if (unexpected.length > 0) {
    throw new Error(`unexpected platform packages: ${unexpected.join(", ")}`);
  }

  const names = targets.map(platformPackageName);
  const linked = Object.keys(optionalDependencies).sort();
  if (linked.join() !== [...names].sort().join()) {
    throw new Error("optionalDependencies do not match the platform packages");
  }
  for (const [index, target] of targets.entries()) {
    const { os, cpu, libc } = PREBUILT_TARGETS.find((entry) => entry.target === target);
    const manifest = readManifest(path.join(packages, target));
    const name = names[index];
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error(
        `${target} contains ${manifest.name}@${manifest.version}, not ${name}@${version}`,
      );
    }
    const files = [moduleName, noticesName];
    const expected = { main: moduleName, files, os: [os], cpu: [cpu] };
    if (libc) expected.libc = [libc];
    const actual = {
      main: manifest.main,
      files: manifest.files,
      os: manifest.os,
      cpu: manifest.cpu,
      libc: manifest.libc,
    };
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${target} describes another platform or addon: ${JSON.stringify(actual)}`);
    }
    if (optionalDependencies[name] !== version) {
      throw new Error(`package.json links ${name}@${optionalDependencies[name]}, not ${version}`);
    }
  }
  return targets.map((target) => path.join(packages, target));
}

async function main() {
  const plan = [];
  const packages = [...platformPackages(), root].map((directory) => ({
    directory,
    local: localShasum(directory),
  }));
  for (const { directory, local } of packages) {
    const { name, version } = readManifest(directory);
    const remote = await remoteShasum(name, version);
    if (remote !== null && remote !== local) {
      if (values["ignore-mismatch"]) {
        console.warn(`${name}@${version} differs from the registry; ignored for this dry run`);
      } else {
        throw new Error(
          `${name}@${version} is already published with different contents ` +
            `(registry ${remote}, local ${local}); inspect it before retrying`,
        );
      }
    }
    plan.push({
      directory,
      name,
      version,
      published: remote !== null,
      identical: remote === local,
    });
  }

  for (const { directory, name, version, published, identical } of plan) {
    if (published) {
      const contents = identical ? "identical" : "different";
      console.log(`${name}@${version} is already published with ${contents} contents; skipping`);
      continue;
    }
    const args = ["publish", directory, "--access", "public", "--tag", values.tag, ...registryArgs];
    if (dryRun) args.push("--dry-run");
    else args.push("--provenance");
    runNpm(args, { stdio: "inherit" });
    console.log(`${dryRun ? "Would publish" : "Published"} ${name}@${version}`);
  }
}

main().catch((error) => {
  console.error(`npm publish failed: ${error.message}`);
  process.exit(1);
});
