"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { gunzipSync } = require("node:zlib");
const tar = require("tar-stream");

const moduleName = "webrtc_node.node";
// The licenses of the libraries that are linked into the addon.
const noticesName = "THIRD_PARTY_LICENSES";
const maxArchiveBytes = 64 * 1024 * 1024;
const maxAddonBytes = 128 * 1024 * 1024;
// Matches CMAKE_OSX_DEPLOYMENT_TARGET in CMakeLists.txt.
const maxMinimumMacOS = 11;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function checksumFileName(archiveName) {
  return `${archiveName}.sha256`;
}

function checksumFileContents(archiveName, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid SHA-256 digest");
  return `${digest}  ${archiveName}\n`;
}

function parseChecksumFile(contents, archiveName) {
  if (Buffer.byteLength(contents, "utf8") > 4096) throw new Error("checksum file is too large");
  const lines = contents.trimEnd().split(/\r?\n/);
  if (lines.length !== 1) throw new Error("checksum file must contain exactly one entry");
  const match = /^([a-fA-F0-9]{64}) {2}([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(lines[0]);
  if (!match) throw new Error("checksum file has an invalid format");
  if (match[2] !== archiveName) throw new Error(`checksum file names unexpected asset ${match[2]}`);
  return match[1].toLowerCase();
}

function verifyArchiveChecksum(archiveBuffer, checksumContents, archiveName) {
  if (archiveBuffer.length === 0) throw new Error("prebuild archive is empty");
  if (archiveBuffer.length > maxArchiveBytes) throw new Error("prebuild archive is too large");
  const expected = Buffer.from(parseChecksumFile(checksumContents, archiveName), "hex");
  const actual = Buffer.from(sha256(archiveBuffer), "hex");
  if (!crypto.timingSafeEqual(actual, expected)) throw new Error("prebuild SHA-256 mismatch");
}

function expectedBinary(platform, arch, libcTag) {
  if (platform === "linux" && arch === "x64") {
    if (libcTag !== "glibc" && libcTag !== "musl") {
      throw new Error(`unsupported Linux libc target ${libcTag || "unknown"}`);
    }
    return { format: "ELF", machine: 62, libcTag };
  }
  if (platform === "linux" && arch === "arm64") {
    if (libcTag !== "glibc" && libcTag !== "musl") {
      throw new Error(`unsupported Linux libc target ${libcTag || "unknown"} for arm64`);
    }
    return { format: "ELF", machine: 183, libcTag };
  }
  if (platform === "win32" && arch === "x64") {
    return { format: "PE", machine: 0x8664 };
  }
  if (platform === "win32" && arch === "arm64") {
    return { format: "PE", machine: 0xaa64 };
  }
  if (platform === "darwin" && arch === "x64") {
    return { format: "Mach-O", machine: 0x01000007 };
  }
  if (platform === "darwin" && arch === "arm64") {
    return { format: "Mach-O", machine: 0x0100000c };
  }
  throw new Error(`unsupported prebuild target ${platform}-${arch}`);
}

function readBinaryIdentity(buffer) {
  if (buffer.length >= 20 && buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    if (buffer[4] !== 2) throw new Error("prebuild ELF binary is not 64-bit");
    const byteOrder = buffer[5];
    if (byteOrder !== 1 && byteOrder !== 2) throw new Error("prebuild ELF byte order is invalid");
    return {
      format: "ELF",
      machine: byteOrder === 1 ? buffer.readUInt16LE(18) : buffer.readUInt16BE(18),
    };
  }

  if (buffer.length >= 64 && buffer.subarray(0, 2).toString("ascii") === "MZ") {
    const headerOffset = buffer.readUInt32LE(0x3c);
    if (
      headerOffset > buffer.length - 6 ||
      !buffer.subarray(headerOffset, headerOffset + 4).equals(Buffer.from("PE\0\0", "binary"))
    ) {
      throw new Error("prebuild PE header is invalid");
    }
    return { format: "PE", machine: buffer.readUInt16LE(headerOffset + 4) };
  }

  if (buffer.length >= 8 && buffer.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))) {
    return { format: "Mach-O", machine: buffer.readUInt32LE(4) };
  }

  throw new Error("prebuild binary format is not recognized");
}

function verifyBinaryTarget(buffer, platform, arch, libcTag = null) {
  if (buffer.length === 0) throw new Error("prebuild addon is empty");
  if (buffer.length > maxAddonBytes) throw new Error("prebuild addon is too large");
  const expected = expectedBinary(platform, arch, libcTag);
  const actual = readBinaryIdentity(buffer);
  if (actual.format !== expected.format || actual.machine !== expected.machine) {
    throw new Error(
      `prebuild binary target mismatch: expected ${platform}-${arch}, found ${actual.format} machine 0x${actual.machine.toString(16)}`,
    );
  }
  if (expected.libcTag === "glibc" && !buffer.includes(Buffer.from("libc.so.6"))) {
    throw new Error("prebuild binary target mismatch: expected glibc linkage");
  }
  // musl names its dynamic loader after the architecture.
  const muslLoader = arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1";
  if (expected.libcTag === "musl" && !buffer.includes(Buffer.from(muslLoader))) {
    throw new Error("prebuild binary target mismatch: expected musl linkage");
  }
}

// Names the DLLs in the import and delay-import tables of a 64-bit PE file.
function readPeImports(buffer) {
  const header = buffer.readUInt32LE(0x3c);
  const sectionCount = buffer.readUInt16LE(header + 6);
  const optionalSize = buffer.readUInt16LE(header + 20);
  const optional = header + 24;
  if (optionalSize === 0) return [];
  const directoryCount = buffer.readUInt32LE(optional + 108);
  const sections = Array.from({ length: sectionCount }, (_, index) => {
    const section = optional + optionalSize + index * 40;
    return {
      address: buffer.readUInt32LE(section + 12),
      size: buffer.readUInt32LE(section + 16),
      offset: buffer.readUInt32LE(section + 20),
    };
  });
  const fileOffset = (address) => {
    const section = sections.find(
      (entry) => address >= entry.address && address < entry.address + entry.size,
    );
    if (!section) throw new Error("prebuild PE import table is invalid");
    return address - section.address + section.offset;
  };
  const names = [];
  // Directory index, descriptor size and offset of the name field.
  for (const [directory, size, nameField] of [
    [1, 20, 12],
    [13, 32, 4],
  ]) {
    if (directory >= directoryCount) continue;
    const table = buffer.readUInt32LE(optional + 112 + directory * 8);
    if (table === 0) continue;
    for (let entry = fileOffset(table); ; entry += size) {
      const address = buffer.readUInt32LE(entry + nameField);
      if (address === 0) break;
      const start = fileOffset(address);
      names.push(buffer.toString("latin1", start, buffer.indexOf(0, start)));
    }
  }
  return names;
}

// Reads the oldest macOS version a Mach-O file supports, as [major, minor].
function readMinimumMacOS(buffer) {
  const commandCount = buffer.readUInt32LE(16);
  let offset = 32;
  for (let index = 0; index < commandCount; index += 1) {
    const command = buffer.readUInt32LE(offset);
    // LC_BUILD_VERSION stores the platform first; LC_VERSION_MIN_MACOSX does not.
    if (command === 0x32 || command === 0x24) {
      const version = buffer.readUInt32LE(offset + (command === 0x32 ? 12 : 8));
      return [version >>> 16, (version >>> 8) & 0xff];
    }
    offset += buffer.readUInt32LE(offset + 4);
  }
  throw new Error("prebuild Mach-O binary names no minimum macOS version");
}

// Rejects an addon that needs more than the operating system Node.js runs on.
function verifyBinaryRequirements(buffer) {
  const { format } = readBinaryIdentity(buffer);
  if (format === "Mach-O") {
    const [major, minor] = readMinimumMacOS(buffer);
    if (major > maxMinimumMacOS) {
      throw new Error(
        `prebuild addon needs macOS ${major}.${minor}, newer than ${maxMinimumMacOS}.0`,
      );
    }
    return;
  }
  if (format !== "PE") return;
  const runtime = readPeImports(buffer).filter((name) =>
    /^(?:concrt|msvcp|vcruntime)\d/i.test(name),
  );
  if (runtime.length > 0) {
    throw new Error(`prebuild addon needs the Visual C++ runtime: ${runtime.join(", ")}`);
  }
}

async function readAddon(archiveBuffer) {
  // Decode only the checksummed bytes. No archive path is ever used for filesystem I/O.
  const data = gunzipSync(archiveBuffer, { maxOutputLength: maxAddonBytes + 1024 * 1024 });
  const extract = tar.extract();
  let addon;
  extract.on("entry", ({ name, size, type }, stream, next) => {
    if (
      addon ||
      name !== moduleName ||
      type !== "file" ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > maxAddonBytes
    ) {
      next(new Error("prebuild archive contains invalid entry"));
      return;
    }
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => {
      addon = Buffer.concat(chunks);
      if (addon.length !== size) return next(new Error("prebuild archive addon size is invalid"));
      next();
    });
  });
  await pipeline([data], extract);
  if (!addon) throw new Error(`prebuild archive must contain exactly ${moduleName}`);
  return addon;
}

async function validateArchiveFile({
  archivePath,
  checksumContents,
  archiveName = path.basename(archivePath),
  platform,
  arch,
  libcTag = null,
}) {
  if (fs.statSync(archivePath).size > maxArchiveBytes)
    throw new Error("prebuild archive is too large");
  const archiveBuffer = fs.readFileSync(archivePath);
  verifyArchiveChecksum(archiveBuffer, checksumContents, archiveName);
  const addon = await readAddon(archiveBuffer);
  verifyBinaryTarget(addon, platform, arch, libcTag);
  verifyBinaryRequirements(addon);
  const extractionRoot = fs.mkdtempSync(path.join(path.dirname(archivePath), ".verified-"));
  try {
    const addonPath = path.join(extractionRoot, moduleName);
    fs.writeFileSync(addonPath, addon, { flag: "wx" });
    return addonPath;
  } catch (error) {
    fs.rmSync(extractionRoot, { recursive: true, force: true });
    throw error;
  }
}

async function installArchive(options) {
  const addonPath = await validateArchiveFile(options);
  const extractionRoot = path.dirname(addonPath);
  const destinationPath = options.destinationPath;
  const temporaryPath = `${destinationPath}.verified-${process.pid}`;

  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.copyFileSync(addonPath, temporaryPath);
    fs.rmSync(destinationPath, { force: true });
    fs.renameSync(temporaryPath, destinationPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
    fs.rmSync(extractionRoot, { recursive: true, force: true });
  }
}

function writeChecksumFile(archivePath) {
  const archiveName = path.basename(archivePath);
  const digest = sha256(fs.readFileSync(archivePath));
  const checksumPath = `${archivePath}.sha256`;
  fs.writeFileSync(checksumPath, checksumFileContents(archiveName, digest), "utf8");
  return checksumPath;
}

module.exports = {
  checksumFileContents,
  checksumFileName,
  installArchive,
  maxArchiveBytes,
  moduleName,
  noticesName,
  parseChecksumFile,
  sha256,
  validateArchiveFile,
  verifyArchiveChecksum,
  verifyBinaryRequirements,
  verifyBinaryTarget,
  writeChecksumFile,
};
