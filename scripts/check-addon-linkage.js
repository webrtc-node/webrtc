"use strict";

// Fails when a release addon needs OpenSSL as a shared library.
//
//   node scripts/check-addon-linkage.js <output of readelf -d or otool -L>

const fs = require("node:fs");

const DEPENDENCY = /Shared library:|\(compatibility version /;
const OPENSSL = /lib(?:ssl|crypto)\b[^/]*\.(?:so|dylib)/i;

function checkLinkage(listing) {
  const dependencies = listing.split(/\r?\n/).filter((line) => DEPENDENCY.test(line));
  // Every addon needs at least the C library, so an empty list means a failed inspection.
  if (dependencies.length === 0) throw new Error("no shared library dependencies were listed");
  const forbidden = dependencies.filter((line) => OPENSSL.test(line));
  if (forbidden.length > 0) {
    throw new Error(`the addon depends on a shared OpenSSL:\n${forbidden.join("\n")}`);
  }
  return dependencies.length;
}

if (require.main === module) {
  try {
    const count = checkLinkage(fs.readFileSync(process.argv[2], "utf8"));
    console.log(`Addon linkage verified: ${count} dependencies, none of them OpenSSL`);
  } catch (error) {
    console.error(`Addon linkage check failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { checkLinkage };
