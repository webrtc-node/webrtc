# WebRTC for Node.js

`@webrtc-node/webrtc` gives Node.js the `RTCPeerConnection` and `RTCDataChannel`
classes of browsers, with prebuilt binaries for Linux, macOS and Windows. It
supports data channels, not audio or video.

```sh
npm install @webrtc-node/webrtc
```

```js
import { RTCPeerConnection } from "@webrtc-node/webrtc";
```

The source is on [GitHub](https://github.com/webrtc-node/webrtc).

## Start here

- [How to use WebRTC in Node.js](webrtc-in-nodejs.md): what Node.js can do, and how to
  connect a browser to a server
- [Installation](installation.md)
- [Using WebRTC libraries](libraries.md): simple-peer, y-webrtc, PeerJS, Trystero
- [Comparison of WebRTC packages](comparison.md)
- [Moving from another package](migration.md): wrtc, @roamhq/wrtc,
  node-datachannel, webrtc-polyfill

## Reference

- [Versioning and compatibility](compatibility.md)
- [Running in production](production.md)
- [Upgrading](upgrading.md)
- [Architecture](architecture.md)
- [Conformance](conformance.md)
- [Development](development.md)
- [Troubleshooting and upstream contributions](troubleshooting.md)
- [Intentional Divergences](divergences.md)
- [Nonstandard libdatachannel Extensions](nonstandard.md)
