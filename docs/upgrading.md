# Upgrading

The [changelog](../CHANGELOG.md) lists every change. This page covers those that
can need a change in your application.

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
