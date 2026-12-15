"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

test("incremental native builds refresh both dependency defaults before explicit overrides", () => {
  // Capture the real configure invocation without building the addon.
  const script = `
    require("node:child_process").execFileSync = (program, args) => {
      if (program === "cmake" && args.includes("-S")) console.log(JSON.stringify(args));
    };
    require(process.argv[1]);
  `;
  const overrides = [
    "LIBDATACHANNEL_REPOSITORY=https://example.invalid/dependency.git",
    "LIBDATACHANNEL_PINNED_COMMIT=0123456789abcdef0123456789abcdef01234567",
  ];
  const args = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "-e",
        script,
        require.resolve("../../src/native/build.js"),
        ...overrides.map((value) => `--CD${value}`),
      ],
      { encoding: "utf8" },
    ),
  );
  for (const value of overrides) {
    const key = value.split("=")[0];
    const reset = args.indexOf(`-U${key}`);
    assert.ok(reset >= 0, `missing reset for ${key}`);
    assert.ok(args.indexOf(`-D${value}`) > reset);
  }
});
