"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { selectJobs } = require("./ci-jobs");
const root = path.resolve(__dirname, "..");

function changedPaths(directory = root, spawn = spawnSync) {
  function git(...args) {
    const result = spawn("git", args, {
      cwd: directory,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return result.status === 0 ? result.stdout : null;
  }
  const base = git("merge-base", "HEAD", "origin/main")?.trim();
  if (!base) return null;
  const paths = [
    git("diff", "--no-renames", "--name-only", "-z", base, "--"),
    git("diff", "--cached", "--no-renames", "--name-only", "-z", base, "--"),
    git("ls-files", "-z", "--others", "--exclude-standard"),
  ];
  if (paths.includes(null)) return null;
  return [...new Set(paths.flatMap((s) => s.split("\0")))].filter(Boolean).sort();
}

function verificationSteps(mode, paths = null) {
  if (!["full", "--fast", "--changed"].includes(mode))
    throw new Error("Expected --fast or --changed");
  const steps = ["check", "types:check", "test:tooling"];
  if (mode === "--fast") return steps;
  const jobs = selectJobs(mode === "--changed" ? paths : null);
  if (Object.values(jobs).some(Boolean)) steps.push("native:check", "build");
  if (jobs["build-test"]) steps.push("test:native", "api:check");
  if (jobs["wpt-smoke"])
    steps.push("wpt:ensure", "wpt:selection:check", "wpt:smoke", "wpt:smoke:check");
  if (jobs["chrome-e2e"]) steps.push("e2e:chrome");
  if (jobs["package-artifact"]) steps.push("prebuild:package", "prebuild:install");
  return steps;
}

function runSteps(steps, run) {
  for (const step of steps) {
    const result = run(step);
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length > 1) throw new Error("Choose either --fast or --changed");
  const mode = args[0] ?? "full";
  const files = mode === "--changed" ? changedPaths() : null;
  if (mode === "--changed" && !files)
    console.warn("No reliable comparison with origin/main. Running full verification.");
  const steps = verificationSteps(mode, files);
  console.log("Local checks", steps.join(", "));
  if (!process.env.npm_execpath) throw new Error("Run with npm run verify");
  process.exitCode = runSteps(steps, (step) =>
    spawnSync(process.execPath, [process.env.npm_execpath, "run", step], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    }),
  );
}

module.exports = { changedPaths, verificationSteps, runSteps };
