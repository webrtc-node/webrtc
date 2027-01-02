"use strict";

const fs = require("node:fs");

// A missing comparison (manual dispatch or unavailable base) requires the full matrix.
function selectJobs(paths) {
  const runtime =
    paths === null ||
    paths.some(
      (file) =>
        // The documentation site has no effect on the package.
        (file.startsWith(".github/workflows/") && file !== ".github/workflows/docs.yml") ||
        file.startsWith(".github/actions/") ||
        file === "scripts/ci-jobs.js" ||
        file.startsWith("src/") ||
        file.startsWith(".github/vcpkg-triplets/") ||
        [
          "CMakeLists.txt",
          "vcpkg.json",
          "tsconfig.build.json",
          "package.json",
          "package-lock.json",
        ].includes(file),
    );
  const native =
    runtime ||
    paths.some(
      (file) =>
        file.startsWith("test/") ||
        // The native tests run the examples.
        /^examples\/.+\.js$/.test(file) ||
        [
          "index.d.ts",
          "scripts/check-api-surface.js",
          "scripts/check-native-integration.js",
          "scripts/run-tests.js",
        ].includes(file),
    );

  return {
    "build-test": native,
    "package-artifact":
      native ||
      paths.some(
        (file) =>
          file.startsWith("build-containers/") ||
          [
            "scripts/check-openssl-version.js",
            "scripts/check-prebuilds.js",
            "scripts/platform-packages.js",
            "scripts/package-prebuild.js",
            "scripts/validate-prebuild-install.js",
            "scripts/prebuild-integrity.js",
            "scripts/publish-npm.js",
          ].includes(file),
      ),
    "wpt-smoke":
      native ||
      paths.some(
        (file) =>
          file === "wpt-manifest.json" || (file.startsWith("scripts/") && file.includes("wpt")),
      ),
    "chrome-e2e": runtime || paths.some((file) => file.startsWith("test/e2e/")),
  };
}

function verifyJobs(jobs) {
  const plan = JSON.parse(jobs.changes?.outputs?.plan || "{}");
  const expected = { changes: true, quality: true };
  for (const name of Object.keys(selectJobs(null))) {
    if (typeof plan[name] !== "boolean") throw new Error(`Missing CI decision for ${name}`);
    expected[name] = plan[name];
  }
  for (const name of ["package-static", "package-debian", "package-host"]) {
    expected[name] = plan["package-artifact"];
  }
  for (const [name, required] of Object.entries(expected)) {
    const result = jobs[name]?.result;
    if (result === "success" || (!required && result === "skipped")) continue;
    throw new Error(`${name} did not pass (${result ?? "missing"})`);
  }
  for (const name of Object.keys(jobs)) {
    if (!Object.hasOwn(expected, name)) throw new Error(`Unclassified CI job ${name}`);
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode === "verify") {
    verifyJobs(JSON.parse(process.env.JOB_RESULTS));
  } else if (mode === "all" || mode === "select") {
    const paths = mode === "all" ? null : fs.readFileSync(0, "utf8").split("\0").filter(Boolean);
    const plan = selectJobs(paths);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
    const selected = Object.keys(plan).filter((name) => plan[name]);
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `Additional CI jobs selected: ${selected.join(", ") || "none"}.\n`,
    );
  } else {
    throw new Error("Expected select, all or verify");
  }
}

module.exports = { selectJobs, verifyJobs };
