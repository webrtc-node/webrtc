# Comparison of WebRTC packages for Node.js

Each of these packages gives Node.js an `RTCPeerConnection`. They differ in what
they are built on and in what they cover. This page is written by the maintainers
of `@webrtc-node/webrtc`. Corrections are welcome as an
[issue](https://github.com/webrtc-node/webrtc/issues).

## Which one to choose

- **Data channels with the browser API**, on a server, in a command line tool or in
  tests: `@webrtc-node/webrtc`.
- **Decoded audio and video**, for example to read the pictures of a camera:
  `@roamhq/wrtc`.
- **RTP packets**, for example to forward or record media, or a package without
  native code: `werift`.
- **Electron, Android, or a WebSocket client and server in the same package**:
  `node-datachannel`. This package is not tested on Electron or Android.

`wrtc` had its last release in January 2021. New projects should use one of the
packages above.

## Features

Checked on 26 December 2026 by running each package on Linux x64 with Node.js 22 and
reading its documentation.

|                                             | @webrtc-node/webrtc 1.0.0 | @roamhq/wrtc 0.10.0 | node-datachannel 0.33.7        | werift 0.29.4       |
| ------------------------------------------- | ------------------------- | ------------------- | ------------------------------ | ------------------- |
| Built on                                    | libdatachannel            | Google's libwebrtc  | libdatachannel                 | TypeScript          |
| Data channels                               | Yes                       | Yes                 | Yes                            | Yes                 |
| Audio and video                             | No                        | Yes                 | Yes, as RTP packets            | Yes, as RTP packets |
| Browser API                                 | Yes                       | Yes                 | In `node-datachannel/polyfill` | Yes                 |
| `setLocalDescription()` without an argument | Yes                       | No                  | Yes                            | Yes                 |
| ICE restart                                 | Yes                       | Yes                 | Not in the polyfill            | Yes                 |
| `generateCertificate()`                     | Yes                       | No                  | Not in the polyfill            | No                  |
| TURN over TCP and TLS                       | No                        | Yes                 | No                             | Yes                 |
| Named ES module imports                     | Yes                       | No                  | Yes                            | Yes                 |
| License                                     | MPL-2.0                   | BSD-2-Clause        | MPL-2.0                        | MIT                 |

`webrtc-polyfill` 1.2.2 wraps `node-datachannel` 0.32 with the browser API and
matches its column, with the same two functions missing.

## Platforms

|                              | @webrtc-node/webrtc | @roamhq/wrtc     | node-datachannel | werift           |
| ---------------------------- | ------------------- | ---------------- | ---------------- | ---------------- |
| Node.js                      | 20 or newer         | 20 and 22 listed | 18.20 or newer   | 22 or newer      |
| Linux x64 and arm64 (glibc)  | Yes                 | Yes              | Yes              | No binary needed |
| Linux x64 and arm64 (Alpine) | Yes                 | No               | Yes              | No binary needed |
| macOS x64 and arm64          | Yes                 | Yes              | Yes              | No binary needed |
| Windows x64                  | Yes                 | Yes              | Yes              | No binary needed |
| Windows arm64                | Yes                 | No               | Yes              | No binary needed |

None of them runs an install script.

## Limits of this package

- No audio, video or other media.
- TURN over UDP only. `turns:` and TURN over TCP do not work, which matters on
  networks that block UDP.
- A failed connection cannot be restarted. Restart while it is `disconnected`, or
  create a new peer.
- The first stable release is from December 2026. The other packages have been in
  use for longer.

[Divergences](divergences.md) lists every known difference from browsers. The
behavior is checked with 687 selected
[Web Platform Tests](conformance.md) on Linux, macOS and Windows.

To switch, see [Moving from another package](migration.md).
