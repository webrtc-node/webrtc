import fs = require("node:fs");
import path = require("node:path");

import { currentTarget, PREBUILT_TARGETS, platformPackageName } from "./target";

// Compiled to dist/native, two levels below the package root.
const root = path.resolve(__dirname, "..", "..");
const moduleName = "webrtc_node.node";
const { version } = require("../../package.json") as { version: string };

function* nativeCandidates(packageName: string): Generator<string> {
  const override = process.env.WEBRTC_NODE_NATIVE_PATH;
  if (override) {
    const file = path.resolve(override);
    // Falling back would hide the mistake and run a different binary.
    if (!fs.existsSync(file)) {
      throw new Error(
        `WEBRTC_NODE_NATIVE_PATH names ${file}, which does not exist. Correct the path, ` +
          "or unset the variable to use the installed binary.",
      );
    }
    yield file;
  }
  yield path.join(root, "build", "Release", moduleName);
  yield path.join(root, "build", "Debug", moduleName);
  const platform = platformPackageCandidate(packageName);
  if (platform) yield platform;
}

// The prebuilt binary comes from the optional dependency matching this platform.
function platformPackageCandidate(name: string): string | null {
  let manifest: string;
  try {
    manifest = require.resolve(`${name}/package.json`, { paths: [root] });
  } catch {
    return null;
  }
  const installed = (require(manifest) as { version: string }).version;
  if (installed !== version) {
    throw new Error(
      `${name}@${installed} does not match @webrtc-node/webrtc@${version}. ` +
        "Reinstall so both packages have the same version.",
    );
  }
  return path.join(path.dirname(manifest), moduleName);
}

function isInstalled(name: string): boolean {
  try {
    require.resolve(`${name}/package.json`, { paths: [root] });
    return true;
  } catch {
    return false;
  }
}

// Explains the likely cause of a missing addon, most specific first.
function missingAddonAdvice(target: string, packageName: string): string {
  const docs = "https://github.com/webrtc-node/webrtc/blob/main/docs/installation.md";
  if (!PREBUILT_TARGETS.some((entry) => entry.target === target)) {
    return (
      `No prebuilt binary is published for ${target}. Build one from a source checkout ` +
      `and set WEBRTC_NODE_NATIVE_PATH to it. See ${docs}`
    );
  }
  const others = PREBUILT_TARGETS.map((entry) => platformPackageName(entry.target)).filter(
    (name) => name !== packageName && isInstalled(name),
  );
  if (others.length > 0) {
    return (
      `Found ${others.join(", ")}, installed for another platform. Run the install on ` +
      `the platform that runs the application, so that it adds ${packageName}. See ${docs}`
    );
  }
  return (
    `The prebuilt binary is the optional dependency ${packageName}. Make sure your ` +
    "package manager installs optional dependencies (do not use --omit=optional or " +
    "--no-optional). If a bundler builds the application, mark @webrtc-node/webrtc as " +
    `external. See ${docs}`
  );
}

// Loads the first native addon found; see docs/development.md for the order.
export function loadNative(): unknown {
  const target = currentTarget();
  const packageName = platformPackageName(target);
  const candidates: string[] = [];
  for (const candidate of nativeCandidates(packageName)) {
    candidates.push(candidate);
    if (!fs.existsSync(candidate)) continue;
    try {
      return require(candidate);
    } catch (error) {
      (error as Error).message =
        `Failed to load native addon at ${candidate}: ${(error as Error).message}`;
      throw error;
    }
  }

  const searched = candidates.map((candidate) => `  - ${candidate}`).join("\n");
  throw new Error(
    `No native addon found for ${target}.\nSearched:\n${searched}\n` +
      missingAddonAdvice(target, packageName),
  );
}
