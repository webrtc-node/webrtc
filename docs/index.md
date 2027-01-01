---

layout: home
title: WebRTC for Node.js
---

<div class="home">

<section class="home-hero">
<div>

# WebRTC for Node.js

<p class="home-lead">Connect servers, command-line tools and desktop applications directly to browsers or to each other, with the <code>RTCPeerConnection</code> and <code>RTCDataChannel</code> API you already know.</p>

<div class="home-install">

```sh
npm install @webrtc-node/webrtc
```

</div>

<div class="home-actions">

[Get started](webrtc-in-nodejs.md)
[Compare packages](comparison.md)

</div>
</div>

::: code-group

```js [server.js]
import { RTCPeerConnection } from "@webrtc-node/webrtc";

const peer = new RTCPeerConnection();

peer.ondatachannel = ({ channel }) => {
  channel.onmessage = ({ data }) => {
    channel.send(`echo: ${data}`);
  };
};

await peer.setRemoteDescription(offer);
await peer.setLocalDescription();
// Send peer.localDescription back to the browser.
```

```js [browser.js]
const peer = new RTCPeerConnection();
const channel = peer.createDataChannel("chat");

channel.onopen = () => channel.send("hello");
channel.onmessage = ({ data }) => {
  console.log(data); // echo: hello
};

await peer.setLocalDescription();
// Send peer.localDescription to the server, then
// apply its answer with setRemoteDescription().
```

:::

</section>

<section class="home-section">

## The browser API, built for servers

<div class="home-facts">
<div>

### Standard behavior

Code written for browser data channels works on the server. 687 selected Web Platform Tests have to pass on Linux, macOS and Windows.

</div>
<div>

### A free event loop

Network and encryption work runs on native threads, so heavy traffic does not block your application.

</div>
<div>

### No compiler needed

Prebuilt binaries cover x64 and arm64, and there is no install script. ESM, CommonJS and TypeScript all work.

</div>
<div>

### Documented limits

Semantic versioning, [the cost of each connection](production.md), and [every known difference from browsers](divergences.md) are written down.

</div>
</div>
</section>

<section class="home-section home-split">
<div>

## What it covers

This package moves data: messages, files, game state or any other bytes. For audio and video, the [comparison](comparison.md) names packages that fit.

</div>

| Feature                                                | Status                                          |
| ------------------------------------------------------ | ----------------------------------------------- |
| Data channels: reliable, unordered, partially reliable | Supported                                       |
| Trickle ICE, ICE restart, STUN, TURN over UDP          | Supported                                       |
| `getStats()` for connections and data channels         | Supported                                       |
| One UDP port for many peers                            | [Nonstandard extension](nonstandard.md#udp-mux) |
| TURN over TCP or TLS                                   | Not supported                                   |
| Audio, video and media tracks                          | Not supported                                   |

</section>

<section class="home-section home-split">
<div>

## Where to go next

Node.js 20 or newer is required.

</div>
<div class="home-links">

- [Connect a browser to a server](webrtc-in-nodejs.md#connect-a-browser-to-a-nodejs-server) One HTTP response is enough. No signaling service.
- [Use simple-peer, y-webrtc, PeerJS or Trystero](libraries.md) The setup for each library.
- [Move from wrtc or node-datachannel](migration.md) What to change, and what differs.
- [Run it in production](production.md) Memory, backpressure, limits and shutdown.

</div>
</section>

</div>
