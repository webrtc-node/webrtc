"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertOpensslVersion,
  extractOpensslVersions,
  parseVersion,
} = require("../../scripts/check-openssl-version");

function addon(versionString) {
  // A minimal buffer standing in for a built addon that embeds the given
  // OpenSSL build string among other bytes.
  return Buffer.from(`\x7fELF....some symbols...OpenSSL ${versionString}  1 Jan 2026...more`);
}

test("accepts a patched, supported series", () => {
  assert.equal(assertOpensslVersion(addon("3.5.10")), "3.5.10");
  assert.equal(assertOpensslVersion(addon("3.6.5")), "3.6.5");
  assert.equal(assertOpensslVersion(addon("4.0.3")), "4.0.3");
});

test("rejects the end-of-life 1.1.1 series", () => {
  assert.throws(() => assertOpensslVersion(addon("1.1.1w")), /end-of-life|unsupported/);
});

test("rejects a supported series below its security floor", () => {
  // 3.3 is not a vetted series here; 3.5.8 is below the 3.5.9 floor.
  assert.throws(() => assertOpensslVersion(addon("3.3.7")), /unsupported|end-of-life/);
  assert.throws(() => assertOpensslVersion(addon("3.5.8")), /below the security floor/);
  assert.throws(() => assertOpensslVersion(addon("3.6.2")), /below the security floor/);
});

test("fails when no OpenSSL string is present", () => {
  assert.throws(() => assertOpensslVersion(Buffer.from("no crypto here")), /no OpenSSL version/);
});

test("fails when more than one OpenSSL version is linked", () => {
  const mixed = Buffer.from("OpenSSL 3.5.10 and also OpenSSL 1.1.1w");
  assert.throws(() => assertOpensslVersion(mixed), /multiple OpenSSL versions/);
});

test("enforces an exact pinned version when expected is given", () => {
  assert.equal(assertOpensslVersion(addon("3.5.10"), { expected: "3.5.10" }), "3.5.10");
  assert.throws(
    () => assertOpensslVersion(addon("3.5.10"), { expected: "3.5.9" }),
    /does not match the pinned version/,
  );
});

test("parseVersion orders patch letters and numbers", () => {
  assert.deepEqual(parseVersion("1.1.1w").tuple, [1, 1, 1, 23]);
  assert.deepEqual(parseVersion("3.5.10").tuple, [3, 5, 10, 0]);
});

test("extractOpensslVersions finds each distinct build string", () => {
  assert.deepEqual(extractOpensslVersions(addon("3.5.10")), ["3.5.10"]);
});
