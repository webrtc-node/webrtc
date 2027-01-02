# Changelog

Notable changes to `@webrtc-node/webrtc`. Each release links to its GitHub
release notes, which include the validation evidence for that version. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.1.3] - 2027-01-02

### Added

- The platform packages contain the licenses of the libraries that are linked into the
  addon, in `THIRD_PARTY_LICENSES`.

### Changed

- Large messages after a pause arrive up to two round trips sooner. A connection used to
  send at most 10 packets at once after a pause. It now learns how many packets the
  path takes, up to 128, and sends fewer after a loss.
- Servers with many connections use slightly less CPU time for each received packet.
- Update the pinned libdatachannel revision to `40c70f4`, libjuice to `7176de0` and
  usrsctp to `4ebdc9b`.

### Fixed

- Messages sent right before `RTCPeerConnection.close()` also arrive when the process
  ends on its own right after.
- Two peers in the same process no longer stop delivering when more messages wait for a
  `datachannel` or `message` listener than the connection can buffer.
- A negotiated channel works when its `id` was used before by a channel that the remote
  peer never had, or when it is closed and created again in quick succession.
- `addIceCandidate()` accepts candidates of the current connection while an ICE restart
  is being negotiated.
- Session descriptions with a carriage return inside a line are rejected, as in browsers.
- The TypeScript type of `RTCError` extends `DOMException`, as the class does at runtime.
- Connection setup is more robust.

## [1.1.2] - 2027-01-02

### Fixed

- Messages sent right before `RTCPeerConnection.close()` are no longer dropped when many
  other connections are sending at the same moment.
- With a shared UDP port, a remote peer that stopped without closing its connection can
  connect again from the same address and port at once. Before, the new connection
  waited about 30 seconds, until the old one timed out.

### Changed

- Update the pinned libdatachannel revision to `868ddcf` and libjuice to `4707fbc`.

## [1.1.1] - 2027-01-02

### Fixed

- Closing a peer connection no longer waits up to 50 ms after a channel opened when
  the remote peer already sent a message on that channel. A process that called
  `process.exit()` a few milliseconds after `close()` could end before the remote peer
  learned about it. This started in 1.0.0. `process.exit()` can still cut off a close;
  let the process end by itself when the remote peer must see it.
- A negotiated channel can take the `id` of a channel that just closed. Before, the
  new channel lost messages and closed again. If the earlier channel closed before the
  peers connected, the new one never opened.
- Connections recover faster when the network fails during the DTLS handshake. With
  15% packet loss and a 2-second outage, the slowest tenth took about 5 seconds instead
  of 8, and no connection timed out.
- No `icecandidate` event carries a candidate of a rolled-back offer when two rollbacks
  follow each other closely.
- Answering no longer fails with `InvalidStateError` after a second ICE restart was
  rolled back while the first one was still connecting.
- Rolling back an ICE restart no longer breaks an earlier one that is still
  connecting. Its candidates are reported even if they arrive in the meantime.
- Sending speeds up again within a few round trips after a short network outage. Before,
  it could crawl for several seconds, and closing a channel then took just as long.
- Keep the data channels when a peer with a fixed or shared UDP port restarts ICE after
  an early `createOffer()` call.
- Do not report `failed` when an ICE restart finds no free port while the first
  connection is still starting.
- Keep negotiating with a fixed or shared UDP port after an offer that follows an ICE
  restart is rolled back.
- Remote descriptions with many media sections no longer block the event loop.
- The number of stream resets that wait for missing data is limited.

### Changed

- Update the pinned libdatachannel revision to `804cf6e` and usrsctp to `94b294e`.

## [1.1.0] - 2026-12-30

### Added

- Use `bindAddress` and `portRange` in `nonstandard.configurePeerConnection()` to
  bind a dedicated ICE socket to a local IP address and limit its UDP ports.
  Equal endpoints select a fixed port. With UDP mux, set the address on the
  listener. A port range replaces automatic listener selection and cannot be
  combined with `iceUdpMuxPort`.

### Fixed

- When a local UDP socket cannot bind, gathering finishes and reports an
  `icecandidateerror` with code 701 and an empty URL. A first connection fails.
  During an ICE restart the existing pair keeps carrying data. Free a port and
  restart again to select a new pair.

## [1.0.3] - 2026-12-27

### Changed

- `send()` counts what SCTP still has to send towards the limit of 64 MiB for each
  channel, then throws `OperationError`. A stalled network could make the queue
  grow past the limit before. Empty messages count too.
- `generateCertificate()` no longer blocks JavaScript while it creates an RSA key.
- `RTCCertificate.expires` is read-only, as in browsers.
- `generateCertificate()` rejects RSA public exponents other than 65537 with
  `NotSupportedError`. They were ignored before.
- `nonstandard.configurePeerConnection()` rejects a `maxMessageSize` of 0. No channel
  could open with it. `createDataChannel()` throws `OperationError` when the label and
  protocol do not fit in that size.
- `nonstandard.setLocalIceCredentials()` can be called again until
  `setLocalDescription()` applies the credentials. Descriptions created before the
  last call are rejected.
- `send()` statistics count a message when it is handed to the transport, so a Blob
  that cannot be read is not counted.
- Update the pinned libdatachannel revision to `724d78c` and usrsctp to `483df45`.

### Fixed

- When the remote peer rejects the data section, the channels close and `sctp` becomes
  `null`, as in Chrome. A received message can still reach a late listener.
  A replacement channel created during teardown belongs to the next connection.
- Repeated ICE candidates in an answer no longer crowd out new candidates.
- A channel reports an error if the negotiated message limit cannot fit its OPEN.
- Sends waiting for a Blob share one queue and yield between batches.
- `addIceCandidate()` and `setRemoteDescription()` reject candidates whose component,
  priority, port, related port or TCP type is not valid. A malformed candidate added
  before the answer no longer makes `setLocalDescription()` fail after the answer was
  applied, or drop the candidates after it.
- The members of an ICE candidate are read once and converted as in browsers.
- Rolling back an offer keeps the candidates of the connection that exists, and removes
  those of the offer. Copies of a candidate count once towards the limit, whichever
  way they name their section.
- Changing the `sdp` or `type` of a description that the connection returned no longer
  changes the connection. The TypeScript declarations allow the change.
- `setLocalDescription()` without arguments uses the credentials from
  `nonstandard.setLocalIceCredentials()`.
- A certificate reports the expiry that it really has, and its lifetime starts when the
  key is ready. The expiry is checked even if the property was deleted.
- `close()` of a channel ends within 60 seconds, even when a Blob is never read.
- ICE server URLs work with any mix of upper and lower case.
- Listeners with an abort signal are removed when another abort listener stops the
  event, and leave nothing on the signal once they are removed.
- The recovery of a lost `open` event works again after an attempt ran out of time.
- The `backpressure` and `two-processes` examples fail when nothing is delivered. The
  browser example rejects offers without a data channel, and closes peers that never
  connect.

## [1.0.2] - 2026-12-27

### Fixed

- A candidate that the computer cannot reach no longer fails the whole connection
  on macOS.
- Parsing a remote description with many `rid` attributes takes much less time.

### Changed

- Update the pinned libdatachannel revision to `203f5c8`, libjuice to `7116d7d` and
  usrsctp to `a5f15e4`.

## [1.0.1] - 2026-12-26

### Fixed

- A page that offers audio or video next to its data channel can connect to Node.js
  when Node.js cannot reach the page first, for example behind a home router. The ICE
  candidates of Node.js now belong to the media section that carries the bundle.
  Browsers ignored them in the data section.
- Use the ICE candidates that an answer lists in another section of the bundle, so
  that `restartIce()` works with such a page without trickled candidates.
- `addIceCandidate()` accepts the username fragment of the bundle for a data section
  without ICE credentials of its own.
- A busy channel releases every message once its event has been dispatched.
- Repeated ICE candidates no longer count towards the limit of remote candidates.
- `stopImmediatePropagation()` of a global `Event` skips the remaining listeners.
- Channels that the remote peer opens and closes no longer pile up in memory when
  nothing listens for `datachannel`. A closed channel without messages is dropped at
  once. Others wait for a listener until 16 MiB are held for the peer; then the
  oldest closed ones are dropped, so they do not pause the connection.
- `close()` finishes without delay when the other peer is in the same process and has
  no `datachannel` listener for the messages sent before it.
- A closed channel that waits for a `datachannel` listener no longer reserves its id.

## [1.0.0] - 2026-12-26

The first stable release. The public API now follows semantic versioning, see
[compatibility](docs/compatibility.md). The [upgrade page](docs/upgrading.md) shows
what to change in your code. Coming from 0.4 or earlier, read the entry for
1.0.0-rc.1 too; this one lists what changed since then.

### Breaking changes

- `setRemoteDescription()` rejects invalid ICE credentials, fingerprints and
  answers that do not match the offer with `InvalidAccessError`. Some of these
  were accepted before, others gave `InvalidStateError`.
- A provisional answer starts the connection, and the final answer has to come
  from the same peer.
- The fields of `RTCIceCandidate` are read-only, as in browsers. Create a new
  candidate to change one.
- An `on*` handler runs in the order in which it was set among the listeners. It
  always ran last before. `Object.keys()` of a peer or channel no longer lists
  the handlers.

### Added

- Event listeners support abort signals, and events have
  `stopImmediatePropagation()`.
- `getStats()` reports the traffic of the transport, the DTLS role, version and
  cipher, and the remote certificate. `getRemoteCertificates()` also works for a
  peer in another process.

### Changed

- `open` fires one round trip earlier, as in browsers.
- A slow receiver can hold up to 4 MiB in the SCTP transport instead of 1 MiB.

### Performance

- Large messages transfer two to three times as fast on one machine, with less
  than half the CPU time, and several times as fast on fast links with a long
  delay.
- Lower latency for small messages, also next to a bulk transfer.
- Data channels use CUBIC congestion control, like TCP on most systems.

### Fixed

- Data that was not lost was sent again, and recovery after packet loss was slow
  or ended the connection.
- A busy data channel no longer holds up other channels of the same connection.
- `RTCDtlsTransport` fires `statechange`, and the SCTP transport stays closed
  after the other peer closes.
- Messages that arrived in the moment a channel opened could be lost.
- A connection could stop sending after packet loss.
- Channels close on both sides after packet loss, and messages sent before such a
  close are delivered.
- Closing a channel just as the connection opens also closes it for the peer.
- Creating more than 512 channels before connecting stopped all of them from
  opening.
- Closing a partially reliable channel no longer waits for messages that were lost.
- A channel closed by the peer during a short ICE disconnection no longer fires an
  `error` event.
- `createDataChannel()` throws an `OperationError` when all streams are in use.
- Connections could become very slow after packet loss during setup, and rarely
  freeze with a TURN server.
- Data channels that wait for their event now count towards the receive limit.
- Remote ICE candidates past the limit no longer slow down `addIceCandidate()`.
- Memory of closed data channels is released sooner.
- Child processes no longer inherit the sockets of a peer connection.
- Rare crashes when the process exits while connecting, and when several
  connections close at the same time.

### Native dependencies

- Update the pinned libdatachannel revision to `079eca4`, libjuice to `179ddb6` and
  usrsctp to `f5da189`.

## [1.0.0-rc.1] - 2026-12-25

The first release candidate of 1.0. Install it with
`npm install @webrtc-node/webrtc@next`. The [upgrade page](docs/upgrading.md)
shows what to change in your code.

### Breaking changes

- An open connection keeps Node.js running until `close()` or failure.
- `new RTCCertificate()` throws a `TypeError`. Use
  `RTCPeerConnection.generateCertificate()`.
- `Event`, `EventTarget` and `MessageEvent` are no longer exported. Peers and
  channels accept events made with the Node.js globals.
- `nonstandard.native` is removed.
- A `WEBRTC_NODE_NATIVE_PATH` that does not exist is an error.
- `close()` keeps the last `iceGatheringState`.

### Added

- ICE restart moves a connection to a new network path while its channels stay
  open, also when it is requested before the first answer.
- `RTCPeerConnection.getStats()` for connections and data channels, so libraries
  such as simple-peer work. The [library guide](docs/libraries.md) lists the
  tested ones.
- The legacy callback forms of the signaling methods.
- `iceUdpMuxPort` in `nonstandard.configurePeerConnection()`, for servers with
  several `IceUdpMuxListener` objects. A listener opened on port 0 reports its port.

### Changed

- When the other side closes the connection, data channels close before
  `connectionState` becomes `failed`.
- `createDataChannel()` and `send()` no longer throw while the other side is
  closing the connection.
- Add the `open` listener of a received channel directly in the `datachannel`
  handler. After a timer it can be too late, as in browsers.

### Performance

- Received packets no longer wake a second thread: lower latency and CPU use, and
  higher throughput for large messages.
- Idle connections use far less CPU on Linux servers with many peers, and each
  connection uses less memory.
- Data channels open and deliver their first message several milliseconds sooner.
- Connections open faster when packets are lost during setup.
- The package loads faster.

### Fixed

- Connect after the first offer was rolled back.
- Correct offers that follow an exchange without data channels.
- Accept a new `iceTransportPolicy` until gathering starts.
- On Windows, Node.js could abort while it exited after receiving binary messages
  above 16 KB.

### Native dependencies

- Update the pinned libdatachannel revision to `7b43664`, libjuice to `bc1adce`
  and usrsctp to `cedf922`.

## [0.4.1] - 2026-12-25

This release fixes stalls, crashes and lost messages that also affect earlier
versions. Updating is recommended for every application. It also contains
everything listed under 0.4.0, which was never published to npm. When updating
from 0.3.7, read the changes of both versions.

### Changed

- `connectionState` and `iceConnectionState` become `disconnected` about 3 to 9
  seconds after a peer stops responding and recover when it returns. They used
  to stay `connected` until the connection failed. Channels stay open meanwhile.
- A receiver that can't keep up now slows down the sender. A limited amount of
  messages waits for each peer (16 MiB in each of two queues), and none are
  dropped. The sender sees a higher `bufferedAmount`. Messages for a channel
  that no `datachannel` listener has handled count as well.
- ICE servers with an unsupported transport (TURN over TCP or TLS, STUN over TLS)
  are reported with `icecandidateerror` instead of being ignored.

### Fixed

- Use remote ICE candidates that arrive after the end-of-candidates signal, or
  with a second offer or answer.
- Fire a channel's `open` event after the ICE and connection states that led to
  it, also when the channel was created while the connection was coming up.
- Deliver messages that the peer sent right before it closed, and messages that
  arrive while a slow receiver holds back the sender.
- Deliver messages on a channel that reuses the stream of one just closed, between
  two peers in the same process.
- Deliver the messages of a channel that the peer opened right before it closed the
  connection.
- Report an `error` before `close` on every channel when the peer closes the
  connection, also over a slow network.
- A browser notices reliably that the connection was closed. Its channels often
  stayed open. Closing is also fast while the other side sends a lot of data.
- A process that had closed many busy connections could stay alive forever at exit.
- `send()` no longer throws while `readyState` is still `open` when the peer has
  just failed or closed the channel.
- Handle remote ICE candidates with host names reliably, and limit how many
  remote candidates are used per generation.
- Keep all other connections running while one closes under load.
- Closing many peers whose remote side had disappeared, or exiting with such
  peers open, took 5 seconds and a thread for each one.
- Connections with data in flight failed after about 12 seconds without
  network. They now last as long as idle ones.
- Receive binary messages over 16 KB in Electron.
- Connect data channels to pages that also offer audio or video.
- Renegotiate after the remote peer has restarted ICE.
- Fire `negotiationneeded` after a rollback, for channels created during an
  exchange, and for every pending `restartIce()`.
- Report ICE gathering again after the first offer was rolled back.
- Keep `iceConnectionState` at `failed` after a peer was lost.
- Creating a connection while a WebCrypto job runs no longer aborts the process in
  Linux builds from source that share OpenSSL with Node.js.
- Keep the addon loaded after the last Worker using it has exited.
- Limit the STUN requests that wait in an `IceUdpMuxListener`.
- Objects report their interface name in `Object.prototype.toString()`, and event
  handler attributes store `null` for values that are not objects.
- TypeScript: data channels, candidates and descriptions satisfy the DOM types,
  and the enum types are exported.
- The error for a missing native addon names the likely cause.

### Prebuilt binaries

- Link OpenSSL 3.5.10 on every platform. The release checks the linked version.
- Windows no longer needs the Visual C++ redistributable.
- The macOS binaries are built for macOS 11 and newer instead of macOS 15.
- The Linux binaries no longer contain debug information.

### Native dependencies

- Update the pinned libdatachannel revision to `f4f104d`, libjuice to `20a036b`
  and usrsctp to `c7ea7fb`.

## [0.4.0] - 2026-12-25

This version was tagged but not published to npm. Use 0.4.1, which contains all of
its changes.

### Changed

- `iceTransportPolicy: "relay"` is now enforced. Earlier versions could still
  connect directly and expose host addresses. Relay-only peers now need a
  reachable TURN server over UDP, so a setup that connected without one stops
  connecting.
- Peers in the same process now follow the same signaling order as remote
  peers. Applications that passed a generated answer straight to the caller
  must also apply it on the callee.
- Generated candidates added before a remote description now reject with
  `InvalidStateError`, just like candidates received as JSON. They used to be
  buffered. Queue early candidates in application code until the matching
  remote description has been applied.
- Gathering now ends with an `icecandidate` event whose candidate string is
  empty, followed by the existing `null` event. Generated candidates also carry
  `sdpMLineIndex` and `usernameFragment`.
- Transport listeners now receive changes as they occur. Attach them before
  negotiation or read `iceTransport.state` and `getSelectedCandidatePair()` when
  attaching to an established connection.
- Closing a peer during the handshake no longer reports `disconnected` on the
  other peer in the same process.
- A program that never calls `close()` can now stay alive while ICE candidates
  are gathered, for up to about 24 seconds when a STUN server doesn't answer,
  and then while a connection is being set up, for about 40 seconds if it never
  completes.

For example, with a data channel already created on the caller, apply each
description on its own peer and then flush the answer's queued candidates.

```js
await caller.setLocalDescription();
await callee.setRemoteDescription(caller.localDescription);
const answer = await callee.createAnswer();
await callee.setLocalDescription(answer);
await caller.setRemoteDescription(callee.localDescription);
for (const candidate of pendingCandidates) {
  await caller.addIceCandidate(candidate);
}
```

### Fixed

- Apply `setConfiguration()` changes to ICE servers and transport policy
  before gathering, including after a data channel has been created.
- Track ICE roles, selected pairs and state changes from the native
  transport. Limit disclosure of peer-reflexive candidate information.
- Keep the SCTP transport open when ICE is only temporarily disconnected.
- Handle early checks, replacement offers and rollback without applying
  stale candidates to another generation. Pace checks and nominations.
- Keep the original offer available during gathering on hosts with several
  network interfaces. Coordinate channel delivery when the caller applies
  the answer first.
- Receive large message bursts at full speed when they arrive while a new data
  channel is being announced. Messages in that backlog are also no longer
  dropped if the peer connection fails while it is draining.
- Keep the process alive while ICE candidates are gathered, while an applied
  offer and answer connect, and until a peer in the same process receives the
  last message. It used to exit silently with code 0.
- A data channel opened right after another one closed no longer closes
  immediately when it reuses the same stream.
- Messages keep their order relative to channel open and peer close events, so
  the first messages on a new channel and the last ones before a close are no
  longer lost when the event loop is busy.
- A data channel now always fires its `open` event before it delivers messages,
  including between two peers in the same process.
- End ICE gathering and report `failed` when a peer can't open a UDP socket.
  `iceGatheringState` used to stay `gathering`.

### Native dependencies

- Update the pinned libdatachannel revision to `c1f4e7e` and libjuice to
  `1f145e7`. The relay policy patch is by Jasmin Sehic, from
  [libjuice #363](https://github.com/paullouisageneau/libjuice/pull/363).

### Tests

- Add eight candidate exchange cases to the required WPT suite, increasing
  coverage from 664 to 672 cases. Node.js 20 remains supported.
- Require a complete round trip when checking installed packages and verify
  teardown worker reuse only after workers become idle.

## [0.3.7] - 2026-12-21

### Fixed

- Stop delivering queued messages when the receiving data channel calls
  `close()`. Previously accepted outbound messages can still drain.
- Validate ICE candidate fields before exposing parsed attributes. Match
  selected UDP endpoints to signaled candidates using resolved addresses and
  ports.
- Initialize `RTCSctpTransport.maxMessageSize` to 65,536 bytes before
  negotiation and after rollback. The TypeScript declaration now returns
  `number`. Use `sctp.state` to check whether the association is connected.
- Enforce the negotiated SCTP stream limit. Once connected, an ID at or above
  `maxChannels` throws `OperationError`. A channel created earlier with an
  unsupported ID reports `data-channel-failure` and closes.

### Build and tests

- Fetch and verify only the three libdatachannel submodules used by the build.
- Refresh the Web Platform Tests baseline from 620 to 664 selected cases
  while retaining Node.js 20 support.

## [0.3.6] - 2026-12-15

### Fixed

- Prevent a macOS ICE stall when a dual-stack UDP socket would otherwise
  claim a port already in use by an IPv4 listener.
- Prevent SCTP startup from hanging when a remote INIT arrives before the
  local transport starts.
- Keep queued data channel messages in order when a receive callback is
  installed while more messages arrive.
- Synchronize buffered amount callbacks with transport shutdown.

### Build

- Pin libdatachannel v0.25.0 and libjuice v1.7.6 with
  [targeted backports](docs/development.md#native-dependency-pins), including
  GCC 10 compatibility for source builds.
- Refresh the cached dependency repository and revision together.

## [0.3.5] - 2026-12-14

### Fixed

- Deliver data channel messages consistently across ordinary, bound, and
  cross-realm handlers. Replacing a handler in a microtask now takes effect
  before the next queued message.
- Remove the per-message timer delay for bound handlers. Busy channels on a
  peer now take turns within a bounded delivery window.

### Build

- Separate signaling, channel, and native lifetime management into internal
  modules while preserving the public API and Node-API ABI.
- Add deterministic test discovery, local verification commands, and runtime
  API checks against connected peers.
- Require full WPT conformance on the release commit before npm publication.

## [0.3.4] - 2026-12-13

### Fixed

- Stop the certificate worker before OpenSSL shuts down on explicit Node.js exit.
- Release inactive peers and discard late callbacks for retired channels.
- Bound deferred sends, cancel them on peer shutdown, and count drained bytes
  once when updating `bufferedAmount`.
- Start locally created channels in `connecting` and avoid duplicate ICE
  `checking` events.
- Report SCTP errors even when no `close` listener is installed.
- Require a native channel before announcing it to a peer in the same process.
  Applying a copied offer to another peer no longer closes an active channel.
- Honor channel closure during ICE restart and preserve established transport
  details when rolling back a local restart offer.

### Build

- Use CMake directly for source builds and retain Node.js 20 support.
- Verify the libjuice revision pinned by libdatachannel during source builds.

## [0.3.3] - 2026-12-05

### Fixed

- Update libdatachannel to v0.24.9 with fixes for concurrent SCTP initialization,
  closing a peer during remote description handling, and DTLS setup ordering.
- Update usrsctp to fix races during socket close and partial message delivery.
- Improve TURN authentication when servers repeat an authentication challenge,
  and fix UDP handling on Windows.

### Performance

- Cache the ICE socket address family to avoid a lookup on each send.

### Documentation

- Shorten the README and contributor guide and consolidate WPT instructions in
  `docs/conformance.md`.

## [0.3.2] - 2026-11-24

### Fixed

- Closing many peer connections in quick succession no longer piles up
  background threads; closes reuse idle threads again, as intended in 0.3.0.
- A Node.js process exits right after its last peer connection closes instead
  of about a second later.

## [0.3.1] - 2026-11-24

### Fixed

- After a provisional answer (`pranswer`), `signalingState` could briefly fall
  back to `have-remote-offer` or `have-local-offer`; it now stays
  `have-local-pranswer` or `have-remote-pranswer`.

## [0.3.0] - 2026-11-24

### Changed

- Prebuilt binaries ship as per-platform npm packages, such as
  `@webrtc-node/webrtc-linux-x64-glibc`, installed as optional dependencies.
  The package no longer has an install script or downloads from GitHub, so it
  installs where package managers block install scripts or GitHub is
  unreachable.
- `detect-libc` is the only runtime dependency; an install pulls 3 packages
  instead of 41.
- To use a binary you built yourself, set `WEBRTC_NODE_NATIVE_PATH`;
  `npm install --build-from-source` no longer applies.
- The implementation is written in strict TypeScript and published as
  compiled JavaScript under `dist/` instead of `lib/`. The package entry points
  are unchanged; `index.d.ts` is checked against the implementation at build
  time.
- `maxRetransmits: null` and `maxPacketLifeTime: null` mean `0`, as in
  browsers, instead of "not set". A channel created with
  `maxRetransmits: null` now gets no retransmissions; omit the option or pass
  `undefined` to leave it unset.

### Added

- A Linux arm64 musl prebuild, so every supported target has a binary.
- TypeScript: `addEventListener()` on peer connections and data channels types
  the event for each known event name.

### Fixed

- `RTCPeerConnection.close()` no longer fires `connectionstatechange` or
  `iceconnectionstatechange`, as the W3C specification requires.
- A remote peer closing the connection is reported as `failed` and
  `disconnected` instead of the local-only `closed` state.
- `bufferedamountlow` fires as soon as the native send backlog drains instead
  of up to a polling interval later.
- Several peer connections flooding sends at once no longer fail with
  `Native send queue is full`; each data channel has its own send backlog.
- The same-process pairing registry stays bounded for peers that renegotiate
  repeatedly.
- `createDataChannel()` and `setLocalDescription()` convert their arguments as
  WebIDL requires: dictionary members are read once in order, and labels and
  protocols become well-formed strings.
- `setLocalDescription({})` and `{ type: "pranswer" }` without SDP use the
  current last-created offer or answer, and a cached offer created before the
  first data channel is replaced by one with a data section.
- `new RTCDataChannel()` throws `TypeError`, since only peer connections create
  data channels.
- Closing a peer connection or data channel discards messages and native
  events still queued for it.

### Performance

- Small messages send about 10% faster and use about 12% less CPU.
- Creating a peer connection takes about half as long, because its certificate
  is prepared in the background.
- Closing many peer connections takes about half as long.

## [0.2.6] - 2026-11-20

### Added

- `WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT` caps libdatachannel's shared worker
  pool; automatic sizing applies when it is unset.
- `npm run benchmark:cpu` compares configurations across separate processes.

## [0.2.5] - 2026-11-19

### Fixed

- A data-channel burst followed by `RTCPeerConnection.close()` in the same turn
  is no longer dropped; admitted sends get up to 50 ms to reach SCTP.
- `signalingstatechange` fires from the committed local-description operation
  before its promise resolves.
- Messages already queued for JavaScript are delivered before a remote channel
  error or close.
- Rolled-back offers stay cleared when a late native notification arrives.

0.2.4 was tagged but not published.

## [0.2.3] - 2026-11-19

### Changed

- Native sends run on a per-environment worker with owned payload copies, FIFO
  send and close ordering, and bounded admission.
- Signaling and ICE operations are serialized with argument snapshots.

### Fixed

- Native resource lifetime during close, garbage collection, failed
  construction, and Worker termination.
- Configuration iterable conversion, binary buffer handling, listener dispatch,
  and candidate validation, including control-character injection.

### Added

- Node.js 26 in CI and conformance.

## [0.2.2] - 2026-10-11

### Added

- Linux ARM64 glibc prebuilds.

### Changed

- libdatachannel pinned to v0.24.6, with DTLS startup, TURN deadlock, and ICE
  option parsing fixes.

### Fixed

- Windows ARM64 DTLS crashes.
- Debian Bullseye dependency downloads, keeping the glibc 2.31 baseline.

## [0.2.1] - 2026-06-28

### Fixed

- An unclosed `RTCPeerConnection` with a data channel no longer keeps the
  process alive.
- Late native `datachannel` callbacks after `close()` are dropped.

## [0.2.0] - 2026-06-16

### Added

- The typed `nonstandard` namespace: ICE UDP mux listener, pre-construction
  peer configuration, explicit local ICE credentials, remote fingerprint access,
  and PEM certificate import. See [docs/nonstandard.md](docs/nonstandard.md).

## [0.1.7] - 2026-06-14

### Fixed

- FIFO message delivery when a native batch arrives while older messages are
  queued for dispatch.
- Windows host-runtime compatibility, including Bun.

## [0.1.6] - 2026-06-12

### Changed

- Prebuilds are verified with SHA-256 checksums and target checks before an
  atomic install.

## [0.1.3] - 2026-06-09

### Fixed

- Use libdatachannel's default MTU.

## [0.1.2] - 2026-06-09

### Fixed

- `RTCIceServer.username` and `credential` are forwarded, so authenticated TURN
  servers work.

## [0.1.0] - 2026-06-01

First stable release, with native message batching, reduced copies on the
binary path, and the selected WPT profile as the conformance target.

[1.1.3]: https://github.com/webrtc-node/webrtc/releases/tag/v1.1.3
[1.1.2]: https://github.com/webrtc-node/webrtc/releases/tag/v1.1.2
[1.1.1]: https://github.com/webrtc-node/webrtc/releases/tag/v1.1.1
[1.1.0]: https://github.com/webrtc-node/webrtc/releases/tag/v1.1.0
[1.0.3]: https://github.com/webrtc-node/webrtc/releases/tag/v1.0.3
[1.0.2]: https://github.com/webrtc-node/webrtc/releases/tag/v1.0.2
[1.0.1]: https://github.com/webrtc-node/webrtc/releases/tag/v1.0.1
[1.0.0]: https://github.com/webrtc-node/webrtc/releases/tag/v1.0.0
[1.0.0-rc.1]: https://github.com/webrtc-node/webrtc/releases/tag/v1.0.0-rc.1
[0.4.1]: https://github.com/webrtc-node/webrtc/releases/tag/v0.4.1
[0.4.0]: https://github.com/webrtc-node/webrtc/releases/tag/v0.4.0
[0.3.7]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.7
[0.3.6]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.6
[0.3.5]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.5
[0.3.4]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.4
[0.3.3]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.3
[0.3.2]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.2
[0.3.1]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.1
[0.3.0]: https://github.com/webrtc-node/webrtc/releases/tag/v0.3.0
[0.2.6]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.6
[0.2.5]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.5
[0.2.3]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.3
[0.2.2]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.2
[0.2.1]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.1
[0.2.0]: https://github.com/webrtc-node/webrtc/releases/tag/v0.2.0
[0.1.7]: https://github.com/webrtc-node/webrtc/releases/tag/v0.1.7
[0.1.6]: https://github.com/webrtc-node/webrtc/releases/tag/v0.1.6
[0.1.3]: https://github.com/webrtc-node/webrtc/releases/tag/v0.1.3
[0.1.2]: https://github.com/webrtc-node/webrtc/releases/tag/v0.1.2
[0.1.0]: https://github.com/webrtc-node/webrtc/releases/tag/v0.1.0
