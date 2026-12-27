# Nonstandard libdatachannel Extensions

The `nonstandard` namespace exposes a small, typed set of libdatachannel
capabilities for advanced integrations. These APIs are
implementation-specific and are not part of this package's W3C compatibility
claims. [Versioning and compatibility](compatibility.md) says when they can
change.

## Native worker pool limit

Set `WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT` in the process environment before
launching Node to cap libdatachannel's shared worker pool. The value must be a
decimal integer from 2 to 4,294,967,295. The pool uses the smaller of the configured
limit and libdatachannel's automatic size. An unset variable selects automatic
sizing. Invalid values cause the addon to fail to load with a `RangeError`.

All peers and Node Workers in the process share the setting. The limit applies to
libdatachannel workers. ICE polling, SCTP timers, and addon threads have their own
lifecycles. Use the CPU benchmark to compare settings for a given workload.

## UDP mux

```js
const { nonstandard } = require("@webrtc-node/webrtc");

const listener = new nonstandard.IceUdpMuxListener(9090, "0.0.0.0");
listener.onUnhandledStunRequest(({ ufrag, localUfrag, host, port }) => {
  // Route the request to the application that owns ufrag.
});

listener.close(); // stop() is an equivalent, idempotent alias
```

With port 0, the listener opens a free port, and `port()` returns it.

Callbacks are delivered on the Node event loop. Closing or garbage-collecting
the listener unregisters the native callback, and queued callbacks are
discarded after close.

## Peer connection configuration

Call `configurePeerConnection()` before an operation such as
`createDataChannel()`, `createOffer()`, or `setRemoteDescription()` initializes
the native peer connection.

```js
const { RTCPeerConnection, nonstandard } = require("@webrtc-node/webrtc");

const pc = new RTCPeerConnection({ certificates: [certificate] });
nonstandard.configurePeerConnection(pc, {
  enableIceUdpMux: true,
  maxMessageSize: 262144,
});
```

When `enableIceUdpMux` is true and an `IceUdpMuxListener` is active, the native
peer connection is constrained to the listener's UDP port so libdatachannel
joins the same mux socket. Without an active listener, libdatachannel chooses a
port from its default ICE range.

With several listeners, the oldest open one is used. Set `iceUdpMuxPort` to the
`port()` of another listener to use that one. A server needs this for peers that
reach any listener but the oldest.

`maxMessageSize` must be a positive integer. It also limits the message that opens a
channel, which has 12 bytes and the UTF-8 label and protocol. `createDataChannel()`
throws `OperationError` if this exceeds a known local or negotiated limit. If a
smaller limit becomes known during negotiation, the channel emits an error with
`data-channel-failure` and closes. Channels with `negotiated: true` skip this
opening message. The limit still applies to their data.

`disableFingerprintVerification` defaults to `false`. Set it to `true` only for
a protocol that authenticates the remote certificate fingerprint through a
separate, verified identity mechanism. Disabling DTLS fingerprint verification
without that mechanism permits an active peer to present an unexpected
certificate.

Explicit local ICE credentials can be prepared before the first local
description:

```js
nonstandard.setLocalIceCredentials(pc, {
  iceUfrag: "applicationSelectedUfrag",
  icePwd: "applicationSelectedPassword123",
});

const offer = await pc.createOffer();
await pc.setLocalDescription(offer);
```

The credentials take effect in `setLocalDescription()`. Until then, another call can
replace them. A description that was created before that call can no longer be set, so
create a new one.

The credentials are passed through libdatachannel's `LocalDescriptionInit`.
libjuice requires at least 4 characters for `iceUfrag`, at least 22 characters
for `icePwd`, and accepts only ASCII letters, digits, `+`, and `/`.
`createOffer()` and `createAnswer()` remain browser-shaped: they do not expose a
local description or advance the facade's signaling state. The standard
`setLocalDescription()` call still performs those visible transitions.

After DTLS connects, `nonstandard.getRemoteFingerprint(pc)` returns the actual
remote certificate fingerprint observed by libdatachannel, or `null` if no
fingerprint is available yet.

## Certificate import

```js
const certificate = nonstandard.importCertificate({
  certificatePem,
  privateKeyPem,
  expires: Date.now() + 24 * 60 * 60 * 1000,
});

const pc = new RTCPeerConnection({ certificates: [certificate] });
```

The certificate and private key are parsed and checked for a matching public
key. `expires` is an optional absolute millisecond timestamp and is capped at
the certificate's X.509 expiration. Private key material is retained in
internal weak storage and is not exposed as an `RTCCertificate` property.
