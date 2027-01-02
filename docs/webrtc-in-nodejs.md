# How to use WebRTC in Node.js

Node.js has no WebRTC of its own. Code that runs in a browser fails there with
`ReferenceError: RTCPeerConnection is not defined`. What you need depends on the
job that Node.js has.

| Job of Node.js                                           | What you need                          |
| -------------------------------------------------------- | -------------------------------------- |
| Pass offers and answers between two browsers (signaling) | HTTP or a WebSocket library such as ws |
| Exchange data with a browser or another Node.js process  | This package                           |
| Send, receive or record audio and video                  | A package with media support           |

This package gives Node.js the `RTCPeerConnection` and `RTCDataChannel` classes
of browsers. It has no audio or video. [Comparison](comparison.md) names packages
that do.

## `RTCPeerConnection` is not defined

Install the package and import the class:

```sh
npm install @webrtc-node/webrtc
```

```js
import { RTCPeerConnection } from "@webrtc-node/webrtc";
```

CommonJS works too: `const { RTCPeerConnection } = require("@webrtc-node/webrtc")`.

Libraries that expect the browser globals need them set before they load:

```js
import * as webrtc from "@webrtc-node/webrtc";

const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = webrtc;
Object.assign(globalThis, {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
});

const { Peer } = await import("peerjs");
```

[Using WebRTC libraries](libraries.md) covers simple-peer, y-webrtc, PeerJS and
Trystero.

If the error comes from server-side rendering, as in Next.js, the code was meant
for the browser. Run it only there, for example in an effect, instead of
installing a WebRTC package.

## Connect a browser to a Node.js server

A server can answer the offer of a browser in one HTTP response. No WebSocket or
signaling service is needed.

```js
import { RTCPeerConnection } from "@webrtc-node/webrtc";

// Call this from your HTTP route with the offer, and send back the result as JSON.
export async function answer(offer) {
  const peer = new RTCPeerConnection();
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "failed") peer.close();
  };
  peer.ondatachannel = ({ channel }) => {
    channel.onmessage = ({ data }) => channel.send(`echo: ${data}`);
  };

  const gathered = new Promise((resolve) => {
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === "complete") resolve();
    };
  });
  try {
    await peer.setRemoteDescription(offer);
    await peer.setLocalDescription();
    // Without a data section nothing is gathered, and the wait below would not end.
    if (!peer.sctp) throw new Error("The offer has no data channel");
  } catch (error) {
    peer.close();
    throw error; // Answer the request with status 400.
  }
  await gathered; // The answer now carries every candidate.
  return peer.localDescription;
}
```

In the browser:

```js
const peer = new RTCPeerConnection();
const channel = peer.createDataChannel("chat");
channel.onopen = () => channel.send("hello");
channel.onmessage = ({ data }) => console.log(data);

await peer.setLocalDescription();
const response = await fetch("/offer", {
  method: "POST",
  body: JSON.stringify(peer.localDescription),
});
await peer.setRemoteDescription(await response.json());
```

[browser-to-server.js](https://github.com/webrtc-node/webrtc/blob/main/examples/browser-to-server.js)
is a complete program with both sides.

## Unreliable, unordered messages

Games and live telemetry often prefer a new message to a late one. A data channel
can drop late messages, which a WebSocket cannot:

```js
const channel = peer.createDataChannel("positions", {
  ordered: false,
  maxRetransmits: 0,
});
```

## Reach a server behind NAT

A server with a public address on its network interface needs no extra
configuration. Allow incoming UDP in its firewall.

A cloud server often sees only a private address. Give it a STUN server, so that
it learns its public one:

```js
const peer = new RTCPeerConnection({
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
});
```

Two peers that are both behind NAT can also need a TURN server. This package
supports TURN over UDP.

To serve all peers from one UDP port, use the
[UDP mux](nonstandard.md#udp-mux).

## Why a connection does not open

- The descriptions or candidates did not reach the other side. Log both sides of
  the signaling.
- `addIceCandidate()` ran before `setRemoteDescription()`.
- A firewall blocks UDP. Data channels do not run over TCP in this package.
- The channel was created after the offer. Call `createDataChannel()` first, or the
  offer has no data section.

[Troubleshooting](troubleshooting.md#the-connection-does-not-open) explains how to
turn on native logging.
[Running in production](production.md) covers limits, backpressure and shutdown.
