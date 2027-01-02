# Development

This project builds a Node-API addon and a W3C-style JavaScript facade. Use the
lockfile and keep generated artifacts out of commits.

## Setup

You need Node.js 20 or newer, Git, CMake 3.21 or newer, a C++17 compiler and the
OpenSSL headers and libraries.

| System           | Install                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Debian or Ubuntu | `sudo apt-get install build-essential cmake git libssl-dev`                                                                              |
| Alpine           | `apk add build-base cmake git linux-headers openssl-dev`                                                                                 |
| macOS            | `xcode-select --install`, `brew install cmake openssl@3`, then `export OPENSSL_ROOT_DIR="$(brew --prefix openssl@3)"`                    |
| Windows          | Visual Studio 2022 or newer, or its Build Tools, with the "Desktop development with C++" workload, and OpenSSL from vcpkg as shown below |

```sh
npm ci
npm run native:check
npm run build
```

`native:check` verifies the pinned `libdatachannel` commit, Node-API usage, and
thread-safe callback dispatch. The build invokes CMake directly with the
headers and Windows import definitions from `node-api-headers` and links
`LibDataChannel::LibDataChannelStatic`. Run `npm run clean` when switching
from an older build that cached a different CMake generator.

On Windows, [vcpkg](https://learn.microsoft.com/vcpkg/get_started/get-started) installs
the OpenSSL version that `vcpkg.json` pins. Run this in PowerShell from the checkout,
with the folder of your vcpkg in `VCPKG_ROOT`. Use `arm64-windows-static` on ARM64.

```powershell
$env:VCPKG_OVERLAY_TRIPLETS = "$PWD\.github\vcpkg-triplets"
$env:VCPKG_TARGET_TRIPLET = "x64-windows-static"
$env:VCPKG_INSTALLED_DIR = "$PWD\vcpkg_installed"
$env:CMAKE_TOOLCHAIN_FILE = "$env:VCPKG_ROOT\scripts\buildsystems\vcpkg.cmake"
& "$env:VCPKG_ROOT\vcpkg.exe" install --triplet $env:VCPKG_TARGET_TRIPLET --x-install-root=$env:VCPKG_INSTALLED_DIR
npm run build
```

The facade is TypeScript in `src/`, compiled to CommonJS in `dist/`, which is
what the package entry points, tests, and examples load. `npm run build`
compiles it before the native addon; after changing only TypeScript, run
`npm run build:ts`.

After `npm ci`, run `npm run test:tooling` to compile `src/` and check the CI and packaging
tools without a native build. After building, `npm run test:native` runs the
remaining Node tests, including the WPT runner tests that load the addon.

`npm test` runs both suites. It discovers `*.test.js` files recursively under
`test/` in sorted path order. Put build-independent tooling tests in
`test/tooling/`. Discovery skips `fixtures/`, `node_modules/` and `e2e/`
directories. Run browser tests separately with `npm run e2e:chrome`.

`npm test` also builds and runs the small native send-queue test executable.
These C++ tests cover queue saturation and teardown with a blocked worker; the
Node tests separately exercise payload conversion and real transport delivery.

### Native dependency pins

CMake and `wpt-manifest.json` pin the same repository and full commit.
The [libdatachannel build](https://github.com/webrtc-node/libdatachannel/commit/40c70f4a7b9f24b391d1405e9351635d762498a6)
starts at [v0.25.0](https://github.com/paullouisageneau/libdatachannel/releases/tag/v0.25.0).
Its `deps/libjuice` submodule starts at [v1.7.6](https://github.com/paullouisageneau/libjuice/releases/tag/v1.7.6).
The only changes on top of those releases are listed below.

| Dependency     | Backport                                                                                                                                                                                                                                                                     | When to remove                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| libdatachannel | [6536990e](https://github.com/webrtc-node/libdatachannel/commit/6536990e2a6444120a965646f0d0882e4d46621e) from [#1683](https://github.com/paullouisageneau/libdatachannel/pull/1683)                                                                                         | The release starts SCTP before replaying an early remote INIT and passes delayed signaling tests.                                                |
| libdatachannel | [04cb4403](https://github.com/webrtc-node/libdatachannel/commit/04cb44035381344fa80fc7a85214baa75f4f2bb7) from [#1692](https://github.com/paullouisageneau/libdatachannel/pull/1692)                                                                                         | The release synchronizes callback reset with active buffered amount notifications and passes teardown tests.                                     |
| libdatachannel | [e862d417](https://github.com/webrtc-node/libdatachannel/commit/e862d417f5f912f1099d9baa9bafbf557d63fffe) from [#1685](https://github.com/paullouisageneau/libdatachannel/pull/1685)                                                                                         | The release builds the packed source on Bullseye with GCC 10.                                                                                    |
| libdatachannel | [bb5ef745](https://github.com/webrtc-node/libdatachannel/commit/bb5ef74529b8625d4437b14d99f5a28866986416) from [#1689](https://github.com/paullouisageneau/libdatachannel/pull/1689)                                                                                         | The release serializes receive queue flushes and passes the message ordering test.                                                               |
| libjuice       | [b3b7e53](https://github.com/webrtc-node/libjuice/commit/b3b7e531be22295d212018e972b38b3164aecbf3) and [2b70fb6](https://github.com/webrtc-node/libjuice/commit/2b70fb6d16ae6430226478bd6f8de0fbfa5dec61) from [#393](https://github.com/paullouisageneau/libjuice/pull/393) | A release prevents Darwin dual-stack binds on occupied IPv4 ports and passes the collision test.                                                 |
| libdatachannel | [cfc399a7](https://github.com/webrtc-node/libdatachannel/commit/cfc399a7ad899c91b6a4049218d28996b3fa318e) selects the patched libjuice repository and gitlink.                                                                                                               | Switch the submodule back to upstream as soon as a verified libjuice release includes the fix. Remove this override when libdatachannel pins it. |

The current ICE changes also include the following patches.

- [libjuice changes](https://github.com/webrtc-node/libjuice/compare/2b70fb6d16ae6430226478bd6f8de0fbfa5dec61...7176de0515695a02f6375f565a858b3c480db8fd) include Jasmin Sehic's [relay policy patch](https://github.com/paullouisageneau/libjuice/pull/363) at `356ee79`. The remaining commits handle server updates before gathering, checklist pacing, early checks, selected pair notifications, reports of an unresponsive peer, sending and receiving datagrams in batches, unreachable addresses ([#394](https://github.com/paullouisageneau/libjuice/pull/394)), peers that return on the same address of a shared port, and fewer formatted candidates. Retire each change when a release provides equivalent behavior and passes relay, TURN, nomination and candidate exchange tests.
- [usrsctp changes](https://github.com/webrtc-node/usrsctp/compare/6a768c4618ca2442cfda21064075f84ff94c1863...4ebdc9bf04f9cd39d5545bb1fed1759dcecf4b46) keep the references of a timer that restarts and stops before its handler runs, report the receiver window while an association shuts down, make a tick visit only the timers that are due, keep a retransmission timer running while data is unacknowledged, retransmit lost data once per round trip, let streams take turns, add CUBIC congestion control, keep local path data out of heartbeats ([#775](https://github.com/sctplab/usrsctp/pull/775)), limit the messages that a nonblocking send can queue, limit the stream resets that wait for data, recover faster after a retransmission timeout, and learn for each path how many packets to send at once. Retire them when libdatachannel pins a usrsctp with equivalent changes.
- [libdatachannel changes](https://github.com/webrtc-node/libdatachannel/compare/04cb44035381344fa80fc7a85214baa75f4f2bb7...40c70f4a7b9f24b391d1405e9351635d762498a6) carry the libjuice pin, configuration updates, candidate metadata, selection snapshots, initial answer handling, ordered ICE agent setup, unresponsive peer reports, receive flow control, packet batches, channels that open without waiting for the acknowledgement, DTLS statistics, a count of the messages that wait to be sent, reuse of the stream of a closed channel, ICE restarts that survive the rollback of a later one, more frequent DTLS retransmissions, faster parsing of `rid` attributes ([#1705](https://github.com/paullouisageneau/libdatachannel/pull/1705)), a single DTLS handshake timer ([#1713](https://github.com/paullouisageneau/libdatachannel/pull/1713)) and a clean OpenSSL error queue after reading certificates ([#1708](https://github.com/paullouisageneau/libdatachannel/pull/1708)). Retire these overrides when upstream exposes equivalent transport events and configuration controls, passes full SDP and trickle tests and pins a suitable libjuice release.

libdatachannel v0.25.1 and libjuice v1.7.7 were reviewed for the fixes that apply to
data channels, and the pins carry all of them. Two changes are left out on purpose.
v0.25.1 pins a usrsctp whose timers no longer run slow
([#774](https://github.com/sctplab/usrsctp/pull/774)). usrsctp has not merged that change.
It caused needless timeouts after a loss with round trips of 80 to 100 ms. The pinned
usrsctp now keeps the retransmission timeout above the round trip time, but the change
showed no gain in tests, so it can wait for upstream. The ICE-TCP fix of libjuice v1.7.7
([#389](https://github.com/paullouisageneau/libjuice/pull/389)) concerns a transport that
this package does not enable.

During a dependency update, fast-forward the fork's default branch from upstream
and fetch the release tags. In each fork, run
`git cherry -v <new-release> <current-pin> <current-base>`. A minus marks an
equivalent patch in the release. Use `git merge-base --is-ancestor <original-commit> <new-release>`
to check the source commits too. An adjusted backport can have a different patch ID.
Review squashed changes separately. Start from the new tag and carry only the missing changes
on a new versioned branch. Keep published commits reachable. Use the upstream
repository directly when no overrides remain. Verify the nested pins, packaged
source build, ordering, macOS ICE, Chrome, conformance and all prebuilds before
adopting the new pin.

For a local Git checkout, `npm run native:check` and CMake verify the pinned
libdatachannel commit and its libjuice, plog and usrsctp revisions. After
switching libdatachannel revisions, run
`git -C libdatachannel submodule sync --recursive` followed by
`git -C libdatachannel submodule update --init --recursive -- deps/libjuice deps/plog deps/usrsctp`.
Without a local checkout, CMake fetches and verifies the same sources. It skips
json and libsrtp because examples and media are disabled. Each `npm run build`
refreshes the repository and commit from source. Pass any intentional
`--CDLIBDATACHANNEL_REPOSITORY` or
`--CDLIBDATACHANNEL_PINNED_COMMIT` override on each build.

The native integration check scans C/C++ sources and headers under `src/`
and `test/`. Only `src/native/certificate.cc` includes OpenSSL directly.
CodeQL builds libdatachannel before tracing the addon and native queue test
on Linux and Windows. Add new translation units to their CMake targets so
these builds include them.

Windows CI and release builds use pinned vcpkg dependencies. CI caches vcpkg
binary packages by the package ABI hashes in the dry-run installation plan.
Each job runs `vcpkg install` to restore compatible packages into its own
installation directory. When updating the vcpkg baseline, check that a second
job with the same plan restores OpenSSL without recompiling it.

The Windows CI and full Conformance matrices use Ninja Multi-Config with MSVC and a separate
sccache directory for compiled objects. Each Node version configures, builds
and tests its own addon. The default Windows build, focused diagnostics and Release
continue to use the Visual Studio generator. To try Ninja locally, use an
MSVC developer shell targeting the requested architecture, a clean `build/`
directory and `CMAKE_GENERATOR=Ninja Multi-Config`. The compiler cache is
optional for local builds.

The addon links the Visual C++ runtime statically, because Node.js does not
ship it and a clean Windows installation may lack it. Prebuild validation
rejects an addon that imports those DLLs.

macOS builds target macOS 11, the oldest version that Node.js 22 supports,
whatever version the build machine runs. Set `MACOSX_DEPLOYMENT_TARGET` to
build for a newer one. Prebuild validation rejects such an addon.

The ARM64 static
triplet builds OpenSSL C code with `/Od` to avoid an access violation during
DTLS handshakes with optimized MSVC builds. OpenSSL assembly implementations,
static linkage, and optimization of the addon and libdatachannel are retained.
This trades OpenSSL C-code performance for working connections; removing the
workaround requires validating an optimized build with a data-channel exchange.

## Choosing a local check

Run `npm run doctor` to inspect Node and Node-API versions, Git, CMake, the
compiler, dependencies, configured OpenSSL headers, local checkouts and the
built addon. It reads local state without fetching sources or changing it.
A missing optional cache is informational.

| Command                       | Coverage                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run verify:fast`         | Biome, declaration checks and tooling tests. Works before the native build.                                                              |
| `npm run verify`              | Fast checks, native integration, build, native tests, runtime API checks, WPT selection and smoke, Chrome and local packed installation. |
| `npm run verify -- --changed` | Fast checks plus local jobs selected by the CI path rules.                                                                               |

Changed mode compares with the merge base of `HEAD` and the local
`origin/main` reference. It includes staged, unstaged and untracked files
and both paths of a rename. Fetch the latest main branch first for a current
comparison. An unavailable comparison selects full local verification.
Each command stops on the first failure. Run the full selected WPT suite in
GitHub Actions.

## Local Checks

Run `npm run check` for documentation-only changes. For runtime, native, API,
package, or test changes, run these checks after [setup](#setup).

```sh
npm run check
npm test
npm run api:check
npm run types:check
```

Use the [WPT smoke checks](conformance.md#running-wpt) for WebRTC facade or WPT
harness changes.

The [CI workflow](https://github.com/webrtc-node/webrtc/blob/main/.github/workflows/ci.yml) always runs lint and type checks.
[The job selector](https://github.com/webrtc-node/webrtc/blob/main/scripts/ci-jobs.js) uses both paths of a rename to select
the native matrix, packed-source build, WPT smoke checks and Chrome tests.
An unavailable base commit triggers all four jobs. The required check rejects
missing results and any skipped job that the selector requested. Run
`node --test test/tooling/ci-jobs.test.js` to check the selection and skip rules.

## Chrome Interoperability

Run the Chrome E2E suite for browser interoperability, signaling, ICE,
buffering, message, or close-propagation changes.

```sh
npm run build
npm run e2e:chrome
```

Google Chrome must be installed. Set `CHROME_PATH` when it is not in a standard
platform location. The suite has no retries and covers both offerer directions,
negotiated and in-band channels, reliability options, text/binary/Blob payloads,
message-size limits, buffering, close propagation, candidate-by-candidate
trickle ICE, repeated connections, and ICE restart behavior. Scenarios run in
fresh processes so unrelated tests do not share libdatachannel's process-global
transport state. One lifetime scenario deliberately cycles negotiated,
partial-reliability, buffered, and ordinary channels in the same process.

## Send-burst latency

From a source checkout, measure public `send()` burst duration and time to yield
the event loop with:

```sh
npm run benchmark:send -- --peers=4 --messages=1000 --size=256 --rounds=8
```

The receiver for each peer runs in a separate Node Worker, so messages travel
through the native transport. The benchmark checks binary sequence numbers,
waits for every receiver after each burst, and reports send-loop, event-loop
yield, and end-to-end delivery timings. It measures local loopback behavior;
use representative peer counts, payload sizes, and network paths for production
capacity decisions. Timing values are informational rather than CI thresholds.

## Receive scheduling

Run `npm run benchmark:receive -- --scenario=text --rounds=5` after building.
A separate sender process and a receiver exchange gathered descriptions over
IPC. The burst request, ordered messages and second-channel echo travel over
native data channels. Each handler gets a warm-up before measured rounds.
The order rotates between rounds.

- `text` sends 128 numbered 128-byte strings on a negotiated channel.
- `binary` sends 128 numbered 1 KiB buffers on an in-band channel.
- `swap` pauses the receiver for 30 ms after requesting 32 messages, then
  replaces `onmessage` in a microtask queued by the first callback.
- `fair` requests 1,024 messages with 25 µs of work per callback, both with
  and without a 60 ms receiver pause to build a backlog.

Each JSON line reports one trial. Arrival p50, p99 and elapsed time start at
the burst request and include any receiver pause. Immediate and echo delays
start at the first callback. The counts show how many messages arrived before
the first microtask, immediate and echo, and how many reached the replacement.
Compare medians for the same machine and Node version. Timing values are
informational. Wrong sequence numbers or payload sizes fail the run.

## Comparison with node-datachannel

`npm run benchmark:compare` drives one data channel through the W3C API, so the
same code runs against this package or node-datachannel's polyfill. The sender
and receiver run in separate Node processes.

```sh
npm run benchmark:compare -- --library=webrtc-node --scenario=rate
npm install --no-save node-datachannel
npm run benchmark:compare -- --library=node-datachannel --scenario=rate
```

The benchmark fails when the receiver exits or nothing arrives for 30 seconds.

Scenarios are `rate` (64-byte binary messages), `text` (64-character strings),
`bulk` (64 KiB messages), and `pingpong` (one message in flight). Pass
`--messages` and `--size` to change the defaults. Each run prints one JSON line
with throughput, CPU per message, event-loop utilization, and receiver peak RSS,
or round-trip percentiles for `pingpong`. Alternate the libraries across several
runs on a quiet machine before comparing.

## CPU and connection lifecycle

Run the CPU benchmark from a source checkout with a built native addon.

```sh
npm run benchmark:cpu -- --peers=16 --direction=both --rounds=40 --messages=64 --idle-ms=18000
```

The offerer and answerer run in separate Node processes. The report includes
CPU time per process during setup, idle, traffic, and close calls. It also
reports CPU per delivered message and p95 burst delivery time, including
the IPC acknowledgment. Endpoint exit time captures cleanup after IPC
disconnect.

Use `--direction=send` or `--direction=receive` to select one-way traffic
relative to the offerer. Use `--pace-ms=16` with `--messages=1` for paced
traffic. On builds with [native worker pool limits](nonstandard.md#native-worker-pool-limit),
pass `--offerer-thread-limit` or `--answerer-thread-limit` to tune one endpoint
at a time. Pass `--package=<directory>` to compare built checkouts or installed
packages.

## Formatting and Linting

Biome is used for JavaScript, TypeScript, and JSON formatting/linting:

```sh
npm run check
npm run lint
npm run format:check
npm run format
```

`npm run check` is the Biome gate used by GitHub Actions. The full Quality job
also runs `npm run types:check`. Use `npm run format` before sending a pull
request.

## Native Binaries

The package has no install script. Each prebuilt target is published as its
own package, such as `@webrtc-node/webrtc-linux-x64-glibc`, whose `os`, `cpu`,
and `libc` fields let the package manager install only the matching binary.
The release workflow adds these packages to the main package as exact-version
optional dependencies when it publishes, so a checkout's `package.json` does
not list them. The targets are defined in `src/native/target.ts`.

The loader uses the first binary it finds:

1. `WEBRTC_NODE_NATIVE_PATH`, an absolute path to a `webrtc_node.node` file. A
   file that does not exist is an error. An empty value counts as unset.
2. A local build in `build/Release` or `build/Debug`.
3. The platform package for the current target. Its version must match the
   main package.

For a platform without a prebuilt binary, build from a source checkout with
`npm ci` and `npm run build`, then point `WEBRTC_NODE_NATIVE_PATH` at
`build/Release/webrtc_node.node`.

To check a release locally, package a built addon with
`npm run prebuild:package`, then run
`npm exec -c "node scripts/validate-prebuild-install.js"`. It builds the
platform package, installs it with the main package from local tarballs with
lifecycle scripts disabled, and loads the addon through CommonJS and ESM.

The Release workflow builds all eight prebuilds and calls the full Conformance
workflow at the same commit. Validation and publication also check out that
commit. The publish job requires successful prebuild validation and the complete
WPT matrix. A focused diagnostic or a passing run on an earlier commit cannot
satisfy this gate. Manual runs exercise both checks and skip publication.

Publishing a GitHub release enables the publish job, which publishes every
platform package and then the main package with `scripts/publish-npm.js`.
The script compares each package with the registry first: a version already
published with identical contents is skipped and a different one stops the
run, so a partly failed publish can be rerun. The `Validate prebuild assets`
job dry-runs the same script on every run, including manual ones.

Release candidates use a version such as `1.0.0-rc.1` and a GitHub release
marked as a prerelease. They publish under the npm tag `next`, so `latest`
stays on the newest stable version. Validation fails when the version and the
prerelease flag disagree.

## Package Artifact

CI packs the npm source once and runs three independent Linux builds.
The static OpenSSL build uses the checkout on Node 20 and Debian Bullseye.
The other two builds verify the same tarball's SHA-256 digest, extract it
into clean directories, install dependencies, build the addon and create and
close a peer connection. Node 20 on Bullseye enforces engine requirements
with install scripts disabled. Node 24 on Ubuntu uses a normal install.
These checks catch missing files in `package.json#files`.

## Documentation site

[VitePress](https://vitepress.dev/) builds `docs/` into
[webrtc-node.github.io/webrtc](https://webrtc-node.github.io/webrtc/). A merge to
`main` publishes it. To preview a change:

```sh
cd docs
npm ci
npm run dev
```

The pages must also read well on GitHub, so use plain Markdown in them. Only the
home page, `docs/index.md`, uses VitePress features. A new page needs a description
and a sidebar entry in `docs/.vitepress/config.mts`. Links to files outside `docs/`
must be full GitHub URLs.
