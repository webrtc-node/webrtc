"use strict";

// Guards against shipping a prebuilt addon whose statically linked OpenSSL is
// end-of-life or below the patch level that fixes known high-severity CVEs.
// The addon embeds its OpenSSL build string (for example "OpenSSL 3.5.10"), so
// the version can be read straight from the binary with no runtime load.
//
// The release workflow builds OpenSSL from a single pinned source for every
// platform. Pass that pin as --expected so the check also fails if a build
// environment silently links a different OpenSSL than the one that was pinned.

const fs = require("node:fs");
const { gunzipSync } = require("node:zlib");

const maxScanBytes = 256 * 1024 * 1024;

// Minimum OpenSSL version per release series that is considered patched against
// the known high-severity CVEs that affect this addon's DTLS/TLS surface.
// A series that is not listed is rejected outright (end-of-life or unvetted).
// Keep this in step with the pinned OpenSSL in .github/workflows/release.yml.
const SECURITY_FLOOR = {
  3.6: [3, 6, 5],
  3.5: [3, 5, 9],
  3.4: [3, 4, 8],
  "4.0": [4, 0, 3],
};

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)([a-z]*)$/.exec(text.trim());
  if (!match) throw new Error(`unrecognized OpenSSL version "${text}"`);
  const letter = match[4] ? match[4].charCodeAt(0) - 96 : 0;
  return {
    text: text.trim(),
    tuple: [Number(match[1]), Number(match[2]), Number(match[3]), letter],
  };
}

function compare(a, b) {
  for (let i = 0; i < 4; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// Extract every distinct "OpenSSL X.Y.Z[letter]" build string in the buffer.
function extractOpensslVersions(buffer) {
  const text = buffer.toString("latin1");
  const found = new Set();
  const pattern = /OpenSSL (\d+\.\d+\.\d+[a-z]*)/g;
  let match;
  while ((match = pattern.exec(text)) !== null) found.add(match[1]);
  return [...found];
}

function readAddonBuffer(filePath) {
  const raw = fs.readFileSync(filePath);
  if (raw.length > maxScanBytes) throw new Error("input is too large to scan");
  // Accept either a raw .node addon or a gzipped prebuild archive.
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    return gunzipSync(raw, { maxOutputLength: maxScanBytes });
  }
  return raw;
}

// Throws when the addon's OpenSSL is missing, inconsistent, below the security
// floor, or (when expected is given) not the pinned version.
function assertOpensslVersion(buffer, { expected = null } = {}) {
  const versions = extractOpensslVersions(buffer);
  if (versions.length === 0) {
    throw new Error("no OpenSSL version string found in the addon");
  }
  if (versions.length > 1) {
    throw new Error(`addon links multiple OpenSSL versions: ${versions.join(", ")}`);
  }

  const parsed = parseVersion(versions[0]);
  const series = `${parsed.tuple[0]}.${parsed.tuple[1]}`;
  const floor = SECURITY_FLOOR[series];
  if (!floor) {
    throw new Error(
      `OpenSSL ${parsed.text} is from an unsupported or end-of-life series; ` +
        `supported series: ${Object.keys(SECURITY_FLOOR).join(", ")}`,
    );
  }
  if (compare(parsed.tuple, floor) < 0) {
    throw new Error(
      `OpenSSL ${parsed.text} is below the security floor ${floor.slice(0, 3).join(".")} for series ${series}`,
    );
  }
  if (expected !== null) {
    const want = parseVersion(expected);
    if (compare(parsed.tuple, want.tuple) !== 0) {
      throw new Error(`OpenSSL ${parsed.text} does not match the pinned version ${want.text}`);
    }
  }
  return parsed.text;
}

function main(argv) {
  const args = argv.slice(2);
  let expected = null;
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--expected") {
      expected = args[i + 1];
      i += 1;
    } else {
      files.push(args[i]);
    }
  }
  if (files.length === 0) {
    process.stderr.write(
      "usage: node scripts/check-openssl-version.js <addon.node|prebuild.tgz>... [--expected X.Y.Z]\n",
    );
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    try {
      const version = assertOpensslVersion(readAddonBuffer(file), { expected });
      process.stdout.write(`ok  ${file}  OpenSSL ${version}\n`);
    } catch (error) {
      failed = true;
      process.stderr.write(`FAIL ${file}  ${error.message}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main(process.argv);

module.exports = {
  SECURITY_FLOOR,
  assertOpensslVersion,
  extractOpensslVersions,
  parseVersion,
  readAddonBuffer,
};
