# Troubleshooting and upstream contributions

## The package does not load

| Message                                           | Cause and fix                                                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No native addon found for <platform>`            | The platform package is missing. Install without `--omit=optional` or `--no-optional`, and keep the package [external](installation.md#bundlers) in a bundler. |
| `Found <package>, installed for another platform` | `node_modules` was copied from another system. Install [where the application runs](installation.md#containers).                                               |
| `<package>@<version> does not match`              | The two packages have different versions. Delete `node_modules` and install again.                                                                             |
| `version 'GLIBC_2.xx' not found`                  | The Linux system is older than the [requirements](installation.md#platform-requirements).                                                                      |
| `Error loading shared library libstdc++.so.6`     | Alpine without the C++ library. Run `apk add libstdc++`.                                                                                                       |
| `WEBRTC_NODE_NATIVE_PATH names <file>`            | The variable points to a file that does not exist. Correct or unset it.                                                                                        |

## The connection does not open

Go through [the common causes](webrtc-in-nodejs.md#why-a-connection-does-not-open)
first. Then set `WEBRTC_NODE_LIBDATACHANNEL_LOG` to `error`, `warning`, `info`, `debug` or
`verbose` before you start Node.js, to see what the native library does:

```sh
WEBRTC_NODE_LIBDATACHANNEL_LOG=debug node server.js
```

The log can contain addresses and credentials. Remove them before you share it.

If a script does not exit, see [Process lifetime](installation.md#process-lifetime).

## Build and load failures from source

Start with `npm run doctor`. Install the locked dependencies with `npm ci`.
Check CMake's source directory, generator and toolchain in
`build/CMakeCache.txt` when a configured checkout differs from the default.
On Windows use the MSVC compiler for the target architecture and the
corresponding vcpkg triplet. A stale generator requires a fresh build directory.
Check the pinned dependency revisions with `npm run native:check`.

For a load error, compare the process architecture and libc with the
[package targets](development.md#native-binaries). A configured
`WEBRTC_NODE_NATIVE_PATH` takes precedence over local builds and must name an
existing file. After correcting
the target, build and run `npm run api:check` and `npm run prebuild:package`
followed by `npm run prebuild:install` to distinguish a local build problem
from a packaging problem.

## Investigating connection failures

1. Record the commit, OS, architecture, Node version and the first failing
   assertion. Preserve the original report. Failures can occur while a test
   helper is opening the connection, before it reaches the named assertion.
2. Use a [focused WPT selector](conformance.md#running-wpt) for the affected
   case. Check the reported ICE states, counts of local and remote candidates,
   selected-pair flag and SCTP state before teardown. A failure with no
   selected pair calls for checking candidate gathering and exchange first.
3. Compare a same-process pair with the Worker or child-process transport
   tests. Use the Chrome suite to check interoperability. For native diagnostics
   set `WEBRTC_NODE_LIBDATACHANNEL_LOG` to `debug` only for the focused run.
   Remove addresses, credentials, descriptions and message contents from any
   logs shared outside the development environment.
4. For a shutdown problem, distinguish channel close, peer close, Worker
   termination and process exit. The native queue tests exercise admission,
   discard and handoff without relying on network timing. See the
   [lifetime rules](architecture.md#native-addon) before changing ownership.

## Where to fix a defect

Keep WebIDL conversion, observable ordering, JavaScript lifetime management and
the Node-API boundary in this repository. For a suspected SCTP, DTLS or ICE
defect, reproduce the behavior against the pinned native dependency. Narrow it
to the component that owns the failure, such as
[libdatachannel](https://github.com/paullouisageneau/libdatachannel) or
[libjuice](https://github.com/paullouisageneau/libjuice).

Check for an existing report or patch before opening one. Follow the upstream
project's contribution rules, include a minimal reproducer and share the
before-and-after results. Submit the fix and regression test there. Once the
fix reaches a usable libdatachannel revision, verify its transitive pins,
update the audited source pin and manifest together, then check the packed
build, transport tests, Chrome and full conformance. Keep the original
failure visible while a dependency change is pending.
