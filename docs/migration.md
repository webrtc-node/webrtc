# Moving from another package

How to replace `wrtc`, `@roamhq/wrtc`, `node-datachannel` or `webrtc-polyfill` in a
project that uses data channels. If your project sends or receives audio or video,
stay with a package that supports it. [Comparison](comparison.md) helps to choose.

This page was checked with `@roamhq/wrtc` 0.10.0, `node-datachannel` 0.33.7 and
`webrtc-polyfill` 1.2.2.

## From wrtc or @roamhq/wrtc

`wrtc` had its last release in January 2021. `@roamhq/wrtc` continues it.

```diff
-const { RTCPeerConnection } = require("@roamhq/wrtc");
+const { RTCPeerConnection } = require("@webrtc-node/webrtc");
```

The classes have the same names, so most data channel code needs no other change.
These parts differ:

- `MediaStream`, `getUserMedia()`, `addTrack()`, `addTransceiver()` and the
  `nonstandard` audio and video sources and sinks do not exist.
- ES modules can import the names directly:
  `import { RTCPeerConnection } from "@webrtc-node/webrtc"`.
- `setLocalDescription()` works without an argument, as in browsers.
- Errors are `DOMException` instances, and peers and channels are `EventTarget`
  instances.
- TURN works over UDP only. `turns:` URLs and `transport=tcp` give no candidates.

Libraries with a `wrtc` option, such as simple-peer, take the module as it is:

```js
import SimplePeer from "simple-peer";
import wrtc from "@webrtc-node/webrtc";

const peer = new SimplePeer({ initiator: true, wrtc });
```

## From node-datachannel/polyfill

```diff
-import { RTCPeerConnection } from "node-datachannel/polyfill";
+import { RTCPeerConnection } from "@webrtc-node/webrtc";
```

`restartIce()` and `RTCPeerConnection.generateCertificate()`, which throw "Not
implemented" there, work here.

## From the node-datachannel API

Its own `PeerConnection` class differs from the browser API, so this move rewrites
the connection code.

| node-datachannel                                | @webrtc-node/webrtc                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `new PeerConnection("name", config)`            | `new RTCPeerConnection(config)`                                                  |
| `iceServers: ["stun:host:3478"]`                | `iceServers: [{ urls: "stun:host:3478" }]`                                       |
| `onLocalDescription(cb)`                        | `await pc.setLocalDescription()`, then `pc.localDescription`                     |
| `onLocalCandidate(cb)`                          | `icecandidate` event                                                             |
| `setRemoteDescription(sdp, type)`               | `await pc.setRemoteDescription({ type, sdp })`                                   |
| `addRemoteCandidate(candidate, mid)`            | `await pc.addIceCandidate({ candidate, sdpMid: mid })`                           |
| `onStateChange(cb)`                             | `connectionstatechange` event                                                    |
| `onDataChannel(cb)`                             | `datachannel` event                                                              |
| `createDataChannel(label, { unordered: true })` | `createDataChannel(label, { ordered: false })`                                   |
| `sendMessage()`, `sendMessageBinary()`          | `send()`                                                                         |
| `onOpen()`, `onMessage()`, `onClosed()`         | `open`, `message` and `close` events                                             |
| `getLabel()`, `getId()`                         | `label`, `id`                                                                    |
| `setBufferedAmountLowThreshold()`               | `bufferedAmountLowThreshold`                                                     |
| `onBufferedAmountLow()`                         | `bufferedamountlow` event                                                        |
| `IceUdpMuxListener`, `enableIceUdpMux`          | [`nonstandard`](nonstandard.md) helpers                                          |
| `bindAddress`                                   | `bindAddress` in [`configurePeerConnection()`](nonstandard.md#local-ice-sockets) |
| `portRangeBegin`, `portRangeEnd`                | `portRange: { min, max }` in the same call                                       |
| `initLogger("Debug")`                           | `WEBRTC_NODE_LIBDATACHANNEL_LOG=debug` in the environment                        |
| `cleanup()`                                     | Not needed. Close each peer                                                      |

- Offers and answers are not sent on their own. Call `setLocalDescription()` after
  creating a channel, and again after receiving an offer.
- Binary messages arrive as an `ArrayBuffer` instead of a `Buffer`. Use
  `Buffer.from(data)`.
- There is no replacement for media tracks, the WebSocket client and server, or
  `proxyServer`.

## From webrtc-polyfill

```diff
-import { RTCPeerConnection } from "webrtc-polyfill";
+import { RTCPeerConnection } from "@webrtc-node/webrtc";
```

- `binaryType` starts as `"arraybuffer"` instead of `"blob"`. Set it when your code
  expects a `Blob`.
- `restartIce()` and `RTCPeerConnection.generateCertificate()`, which throw "Not
  implemented" there, work here.
- The media classes do not exist.

## Process exit

An open connection keeps Node.js running until you call `close()`. If a script or
test no longer exits after the move, look for a peer that is still open. See
[Process lifetime](installation.md#process-lifetime).
