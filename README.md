<img src="docs/assets/logo.svg" alt="webrtc-node logo" width="96" height="96">

# @webrtc-node/webrtc

**WebRTC for Node.js: `RTCPeerConnection` and `RTCDataChannel` on the server, with the
same API as browsers.**

[![npm](https://img.shields.io/npm/v/@webrtc-node/webrtc)](https://www.npmjs.com/package/@webrtc-node/webrtc)
[![CI](https://github.com/webrtc-node/webrtc/actions/workflows/ci.yml/badge.svg)](https://github.com/webrtc-node/webrtc/actions/workflows/ci.yml)
[![Conformance](https://github.com/webrtc-node/webrtc/actions/workflows/conformance.yml/badge.svg)](https://github.com/webrtc-node/webrtc/actions/workflows/conformance.yml)
[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

Use WebRTC data channels to connect servers, command-line tools and desktop
applications directly to browsers or to each other, over encrypted peer-to-peer
connections.

- **Standard API.** Code written for browser data channels works on the server.
  687 selected [Web Platform Tests](https://web-platform-tests.org/) have to pass
  on Linux, macOS and Windows, and CI tests connections with Chrome.
- **Keeps the event loop free.** Network and encryption work runs on native
  threads, so heavy traffic does not block your application.
- **Simple to install.** Prebuilt binaries for Linux, macOS and Windows, on x64
  and arm64. No compiler and no install script.
- **Ready for production.** A stable API under semantic versioning,
  [documented limits](docs/production.md) and npm packages with provenance.
- **Typed.** TypeScript declarations are included. ESM and CommonJS both work.

## Installation

```sh
npm install @webrtc-node/webrtc
```

Requires Node.js 20 or newer. pnpm, Yarn and Bun work too.

## Quick start

```js
const { RTCPeerConnection } = require("@webrtc-node/webrtc");

const alice = new RTCPeerConnection();
const bob = new RTCPeerConnection();

// Exchange ICE candidates. In a real app these go through your signaling server.
alice.onicecandidate = ({ candidate }) => candidate && bob.addIceCandidate(candidate);
bob.onicecandidate = ({ candidate }) => candidate && alice.addIceCandidate(candidate);

bob.ondatachannel = ({ channel }) => {
  channel.onmessage = ({ data }) => {
    console.log(`bob received: ${data}`);
    alice.close();
    bob.close();
  };
};

const channel = alice.createDataChannel("chat");
channel.onopen = () => channel.send("hello from Node.js");

(async () => {
  await alice.setLocalDescription();
  await bob.setRemoteDescription(alice.localDescription);
  await bob.setLocalDescription();
  await alice.setRemoteDescription(bob.localDescription);
})();
```

With ES modules, use `import { RTCPeerConnection } from "@webrtc-node/webrtc"`.

An open connection keeps Node.js running, like an open socket. Call `close()` when
you are done with a peer.

To connect across networks, pass STUN or TURN servers as you would in a browser:

```js
const peer = new RTCPeerConnection({
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
});
```

[How to use WebRTC in Node.js](docs/webrtc-in-nodejs.md) connects a browser to a
server. The [examples](examples/) also show peers in separate processes and
streaming with backpressure.

## When to use it

Use this package to send data: messages, files, game state, or any other bytes. It has
no audio or video support. For media in Node.js, use a package such as
[`@roamhq/wrtc`](https://github.com/WonderInventions/node-webrtc) or
[werift](https://github.com/shinyoshiaki/werift-webrtc). The
[comparison](docs/comparison.md) lists what each package covers.

| Feature                                                | Status                                        |
| ------------------------------------------------------ | --------------------------------------------- |
| Data channels: reliable, unordered, partially reliable | Supported                                     |
| Trickle ICE, ICE restart, STUN, TURN over UDP          | Supported                                     |
| `getStats()` for connections and data channels         | Supported                                     |
| Certificates, `RTCSctpTransport`, `RTCDtlsTransport`   | Supported                                     |
| One UDP port for many peers, PEM certificates          | [Nonstandard extensions](docs/nonstandard.md) |
| TURN over TCP or TLS                                   | Not supported                                 |
| Audio, video and media tracks                          | Not supported                                 |

[Divergences](docs/divergences.md) explains where behavior differs from browsers.

Coming from `wrtc`, `@roamhq/wrtc`, `node-datachannel` or `webrtc-polyfill`? See
[Moving from another package](docs/migration.md).

### Libraries

simple-peer, y-webrtc, PeerJS and Trystero run on this package in Node.js.
[Using WebRTC libraries](docs/libraries.md) shows the setup for each.

## Production use

An idle peer takes about 280 KB of memory, and 1,000 idle peers use about 2% of one
CPU core, measured on Linux x64 with Node.js 22.
[Running in production](docs/production.md) covers the cost of each connection,
limits, backpressure and shutdown.

## Platforms

| OS      | Architectures | Requirements                                  |
| ------- | ------------- | --------------------------------------------- |
| Linux   | x64, arm64    | glibc 2.31 or newer, or musl from Alpine 3.20 |
| macOS   | x64, arm64    | macOS 11 or newer                             |
| Windows | x64, arm64    | Windows 10 or Windows Server 2016, or newer   |

CI tests Node.js 20, 22, 24 and 26. [Installation](docs/installation.md) covers
containers, bundlers and other platforms.

## Documentation

These guides are also at [webrtc-node.github.io/webrtc](https://webrtc-node.github.io/webrtc/).

| Guide                                               | Contents                                                   |
| --------------------------------------------------- | ---------------------------------------------------------- |
| [Using WebRTC in Node.js](docs/webrtc-in-nodejs.md) | Browser to server, common errors                           |
| [Installation](docs/installation.md)                | System requirements, containers, bundlers                  |
| [Running in production](docs/production.md)         | Cost per connection, limits, shutdown                      |
| [Using WebRTC libraries](docs/libraries.md)         | simple-peer, y-webrtc, PeerJS, Trystero                    |
| [Comparison](docs/comparison.md)                    | Other WebRTC packages for Node.js, and when to choose them |
| [Moving from another package](docs/migration.md)    | wrtc, @roamhq/wrtc, node-datachannel, webrtc-polyfill      |
| [Compatibility](docs/compatibility.md)              | What version numbers promise                               |
| [Upgrading](docs/upgrading.md)                      | Changes that can affect your application                   |
| [Divergences](docs/divergences.md)                  | Differences from browsers                                  |
| [Nonstandard extensions](docs/nonstandard.md)       | Features beyond the W3C API                                |
| [Architecture](docs/architecture.md)                | Threads, send backlog, event dispatch                      |
| [Conformance](docs/conformance.md)                  | The selected Web Platform Tests and how they run           |
| [Development](docs/development.md)                  | Building, testing and benchmarking                         |

## Contributing and support

Report bugs and request features in
[GitHub issues](https://github.com/webrtc-node/webrtc/issues). To contribute code,
start with [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems
privately, as described in [SECURITY.md](SECURITY.md). The
[changelog](CHANGELOG.md) lists what changed in each release.

## License

[Mozilla Public License 2.0](LICENSE). Built on
[libdatachannel](https://github.com/paullouisageneau/libdatachannel).
