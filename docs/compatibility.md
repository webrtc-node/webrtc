# Versioning and Compatibility

The package follows [Semantic Versioning](https://semver.org/). From 1.0, a
breaking change to the stable API needs a new major version.

## Stable API

- The names exported by `@webrtc-node/webrtc` and declared in `index.d.ts`,
  except `nonstandard`.
- Their documented behavior, including event order and the `name` of a thrown
  `DOMException`, `TypeError` or `RTCError`.
- `WEBRTC_NODE_NATIVE_PATH`.

## Not covered

- Properties that start with an underscore, and any file under `dist/` or
  `src/`. They are internal even where JavaScript can reach them.
- The text of error messages and logs. Check `name`, not `message`.
- Performance and timing.

The typed `nonstandard` helpers follow libdatachannel. A minor release can change
one. The changelog names the change, and the previous form keeps working for at
least one minor release unless the native library makes that impossible.

## Fixes toward the standard

This package targets the W3C specification. A minor release can correct behavior
that differs from it, unless [Divergences](divergences.md) lists the difference
as intentional. The changelog names each correction.

TypeScript declarations can gain members and more precise types in a minor
release. They are checked with the current TypeScript release and need TypeScript
4.7 or newer.

## Node.js versions

Version 1.0 supports Node.js 20 and newer, and CI tests every even-numbered
release from 20. A minor release can drop a version after its
[end of life](https://github.com/nodejs/release#release-schedule), and the
changelog announces it. The addon uses Node-API 8, so one binary serves every
supported version, and a new Node.js release needs no new binary.

The same policy covers operating systems that their vendor no longer supports.
