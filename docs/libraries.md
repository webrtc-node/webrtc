# Using WebRTC libraries

Popular data channel libraries can use this package on Node.js. The versions
below were tested on Linux x64. Audio and video features of these libraries do
not work, because this package has no media support.

| Library                   | Tested version | How to select this package |
| ------------------------- | -------------- | -------------------------- |
| simple-peer               | 9.11.1         | `wrtc` option              |
| y-webrtc                  | 10.3.0         | `wrtc` in `peerOpts`       |
| PeerJS                    | 1.5.5          | Global `RTCPeerConnection` |
| Trystero                  | 0.27.0         | `rtcPolyfill` option       |
| WebTorrent                | 3.0.21         | npm `overrides`            |
| libp2p (`@libp2p/webrtc`) | 8.0.5          | No option                  |

simple-peer, y-webrtc and WebTorrent need `getStats()`, which versions up to
0.4 do not have. Without it, simple-peer throws a `TypeError` when a channel
opens.

## simple-peer

```js
const Peer = require("simple-peer");
const wrtc = require("@webrtc-node/webrtc");

const peer = new Peer({ initiator: true, wrtc });
peer.on("error", (error) => console.error(error.code, error.message));
```

Always add an `error` listener. When the other side hangs up, simple-peer emits
`ERR_DATA_CHANNEL` before `close`, as it does in Chrome. Node.js exits on an
`error` event without a listener.

Either side can connect first. Register both `connect` listeners before
signaling starts.

## y-webrtc

y-webrtc passes `peerOpts` to simple-peer. Node.js 20 also needs a global
`WebSocket`, for example from the `ws` package.

```js
const wrtc = require("@webrtc-node/webrtc");

const provider = new WebrtcProvider("room", doc, {
  signaling: ["wss://signaling.example.com"],
  peerOpts: { wrtc },
});
```

## PeerJS

PeerJS reads global WebRTC classes when it is loaded, and the page address when
`secure` is not set. Set the globals first, and always set `secure`.

```js
const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } =
  require("@webrtc-node/webrtc");
Object.assign(globalThis, { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate });

const { Peer } = require("peerjs");
const peer = new Peer("id", { host: "peer.example.com", port: 443, secure: true });
```

## Trystero

```js
import { joinRoom } from "trystero";
import { RTCPeerConnection } from "@webrtc-node/webrtc";

const room = joinRoom({ appId: "example", rtcPolyfill: RTCPeerConnection }, "room");
```

## WebTorrent

WebTorrent imports `webrtc-polyfill` directly. Replace that package in the
`package.json` of the application, with the version to use:

```json
{
  "overrides": {
    "webrtc-polyfill": "npm:@webrtc-node/webrtc@<version>"
  }
}
```

## libp2p

`@libp2p/webrtc` imports `node-datachannel` directly and has no option for
another package. It uses extensions that the [nonstandard](nonstandard.md)
helpers also provide, but it needs an adapter between the two. libp2p also waits
for a `connectionstatechange` event after its own `close()`, which
browsers and this package do not send.
