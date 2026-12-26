# Upgrading

The [changelog](https://github.com/webrtc-node/webrtc/blob/main/CHANGELOG.md) lists every change. This page covers those that
can need a change in your application.

## From 0.4 or earlier

Version 1.0 makes these breaking changes.

### An open connection keeps Node.js running

A program that relied on exiting with a connection still open now stays up. Call
`close()` on each peer when you are done with it. The remote peer then fails and
releases its own process. Use `process.exit()` to leave without closing.

```js
// Before: the process exited here, even though the connection was open.
channel.onmessage = ({ data }) => console.log(data);

// After: close the peer to let the process exit.
channel.onmessage = ({ data }) => {
  console.log(data);
  peer.close();
};
```

If you kept a timer only to hold the process open, you can remove it.

### `new RTCCertificate()` throws a `TypeError`

It returned a certificate without a key, which no connection could use.

```js
// Before
const certificate = new RTCCertificate();

// After
const certificate = await RTCPeerConnection.generateCertificate({
  name: "ECDSA",
  namedCurve: "P-256",
});
```

To load your own key, use [`nonstandard.importCertificate()`](nonstandard.md).

### `Event`, `EventTarget` and `MessageEvent` are no longer exported

Peers and channels now accept events made with the Node.js globals. Before, those
threw.

```js
// Before
const { Event } = require("@webrtc-node/webrtc");
channel.dispatchEvent(new Event("custom"));

// After: Event is the Node.js global.
channel.dispatchEvent(new Event("custom"));
```

Replace `new EventTarget()` with the global class too. TypeScript can still import
the three names as types. Events that this package fires are not instances of the
global classes, so check `event.type` instead of `instanceof`.

### `nonstandard.native` is gone

It exposed the raw native binding, which changed between releases. Use the typed
helpers.

```js
// Before
const material = nonstandard.native.importCertificate({ certificatePem, keyPem });

// After
const certificate = nonstandard.importCertificate({ certificatePem, privateKeyPem: keyPem });
```

If you need something that no helper covers, open an issue.

### `WEBRTC_NODE_NATIVE_PATH` must name an existing file

A wrong path used to load another binary without a warning. Now it is an error.

```sh
# Before: used the installed binary. After: throws and names the path.
WEBRTC_NODE_NATIVE_PATH=/opt/missing.node node server.js
```

Correct the path, or unset the variable. An empty value still counts as unset.

### `close()` keeps the last `iceGatheringState`

It used to reset the state to `"new"`. As in Chrome, the last value now stays.

```js
peer.close();
peer.iceGatheringState; // Before: "new". After: "complete", if gathering had finished.
```

To check for a closed peer, use `peer.signalingState === "closed"`.

### Invalid remote descriptions are rejected

`setRemoteDescription()` rejects malformed ICE credentials, missing fingerprints
and answers that do not match the offer with an `InvalidAccessError`, as browsers
do. Some of these were accepted before, others gave an `InvalidStateError`.

### A provisional answer starts the connection

The connection used to wait for the final answer. The final answer must now come
from the same peer as the provisional one.

### The fields of `RTCIceCandidate` are read-only

An assignment is ignored, or throws a `TypeError` in strict mode.

```js
// Before
candidate.candidate = line;

// After
const changed = new RTCIceCandidate({ ...candidate.toJSON(), candidate: line });
```

### `on*` handlers run in the order in which they were set

A handler such as `channel.onmessage` always ran after the listeners of
`addEventListener()`. Now it keeps its place among them, as in browsers. Check
code that sets a handler first and expects a later listener to run before it.

## From 0.3 or earlier

- `RTCSctpTransport.maxMessageSize` is always a number. It is 65,536 before
  negotiation, where it used to be `null`. Use `sctp.state` to check for a
  connection. Changed in 0.3.7.
- `createDataChannel()` throws `OperationError` for a negotiated ID at or above
  `sctp.maxChannels` once connected. Changed in 0.3.7.
- A data channel stops delivering queued messages when its own side calls
  `close()`. Read what you need first. Changed in 0.3.7.

## From 0.2 or earlier

- Install optional dependencies. The binary moved to per-platform packages, and
  `--omit=optional` leaves it out. See [Installation](installation.md).
- Replace `npm install --build-from-source` with a source build and
  `WEBRTC_NODE_NATIVE_PATH`.
- Import only from `@webrtc-node/webrtc`. The internal `lib/` directory is gone.
- Omit `maxRetransmits` and `maxPacketLifeTime` to leave them unset. `null` now
  means `0`, as in browsers.
- Do not wait for `connectionstatechange` after your own `close()`. As the
  specification requires, `close()` fires no state events.
- Handle `failed` when the remote peer closes. The state used to be `closed`.
