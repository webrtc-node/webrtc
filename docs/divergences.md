# Intentional W3C Divergences

This package targets W3C-style `RTCPeerConnection` and `RTCDataChannel`
behavior for Node.js. It intentionally does not expose browser media APIs. The
current implementation diverges from W3C WebRTC in the following places.

## Nonstandard libdatachannel extensions

The typed `nonstandard` namespace exposes ICE UDP muxing, pre-construction
libdatachannel options, explicit initial local ICE credentials, observed remote
fingerprints, and PEM certificate import for advanced integrations. These
operations are implementation-specific and excluded from W3C compatibility
claims.

Fingerprint verification remains enabled unless
`disableFingerprintVerification: true` is explicitly configured before native
peer construction. That option is intended only for protocols that authenticate
the observed fingerprint through a separate verified identity exchange.

## Local SDP application

`libdatachannel` generates local SDP inside `setLocalDescription()`. It does not
provide a public API that applies arbitrary caller-supplied local SDP. The JS
facade accepts `setLocalDescription(description)` for browser compatibility, but
currently uses the description type and lets libdatachannel generate the actual
local SDP.

Impact: WPT cases that mutate local SDP between `createOffer()` and
`setLocalDescription()` are expected to fail until the binding grows a validated
SDP-munging strategy or native support.

## Legacy callback methods

`createOffer()`, `createAnswer()`, `setLocalDescription()`,
`setRemoteDescription()` and `addIceCandidate()` also accept the success and
failure callbacks of the WebRTC legacy interface extensions. Prefer the promise
forms.

Impact: `setLocalDescription()`, `setRemoteDescription()` and
`addIceCandidate()` need both callbacks. With only one, they ignore it and return
the promise. Browsers reject such a call with a `TypeError`.

## Provisional answers

A `pranswer` starts the transport, as in browsers. The final answer has to come from
the same peer. An answer with other ICE credentials is rejected with an
`InvalidAccessError`, as in Firefox. Chrome moves the connection to the other peer.

## Malformed offers during implicit rollback

When a remote offer triggers implicit rollback, a later SDP syntax failure leaves
the rollback applied and the peer in `stable`. This retains the rollback-state
expectation in the pinned `RTCPeerConnection-setRemoteDescription-offer.html`;
some browsers reject malformed SDP before rolling back. That malformed-offer
edge case remains outside the selected expected-pass set.

## Media APIs

This package intentionally excludes media tracks, transceivers, RTP
senders/receivers, media stats, DTMF, capture devices, and `ontrack`. libdatachannel
has RTP/SRTP track primitives, but they do not map directly to the exposed
`RTCPeerConnection` plus `RTCDataChannel` scope.

A remote offer can still contain audio or video sections, as a browser page that
also uses media sends them. The answer rejects each of them and connects the
data section. If the data section shares the ICE transport of the first bundled
section, the answer accepts that section as `inactive` instead, because browsers
with a `max-bundle` policy drop the whole bundle when it is rejected. No media
is received or sent, and later offers keep all negotiated sections in order.

`getStats()` reports `peer-connection`, `transport`, `candidate-pair`,
`local-candidate`, `remote-candidate`, `data-channel` and `certificate` entries.
Its limits are:

- A member is absent when its value is not known. Round-trip times are never
  reported.
- The packets and bytes of the transport are those of DTLS, without STUN and TURN.
  They are not repeated on the candidate pair. Each data channel counts its own
  messages and bytes.
- After `close()`, the transport entry has no traffic counts, remote certificate,
  or TLS version and cipher.
- Only the selected candidate pair is listed, and `nominated` is present only
  once ICE is `completed`.
- A peer-reflexive remote candidate has no address unless the remote side also
  signaled that address.
- A closed channel no longer has an entry. It still counts in
  `dataChannelsOpened` and `dataChannelsClosed`.
- A selector other than `null` is rejected with a `TypeError`, because there are
  no media tracks to select.

Impact: media-oriented WPT files are marked not applicable in
`wpt-manifest.json`.

The selected `historical.html` subset excludes only the legacy
`RTCRtpTransceiver` member check because `RTCRtpTransceiver` is not exposed.

## RTCConfiguration

The JS facade validates and stores W3C-shaped `RTCConfiguration` dictionaries,
including `iceServers`, `iceTransportPolicy`, `bundlePolicy`, `rtcpMuxPolicy`,
`iceCandidatePoolSize`, and `certificates`. `getConfiguration()` returns a
clone of that JS-visible configuration and `setConfiguration()` applies W3C
validation and immutable-field checks.

Configuration inputs accept iterable server/URL/certificate sequences and
inherited dictionary members. Certificates must carry native material from
generation or import. Candidate pool size cannot change while a local
description is applied; a rolled-back initial offer permits it to change again.
The TypeScript `RTCConfigurationInput` and `RTCIceServerInput` types describe
iterable inputs; `getConfiguration()` keeps its array-based result type.

Before gathering starts, `setConfiguration()` applies ICE server and policy
changes to the native transport, including after data channel creation. Once
gathering starts, changing the stored configuration does not reconfigure the
active transport or restart ICE.

Authenticated TURN credentials from the W3C `username` and `credential` fields
are forwarded to libdatachannel. The bundled libjuice ICE backend supports TURN
over UDP only. `stuns:` URLs, `turn:` URLs with `transport=tcp`, and `turns:`
URLs are accepted by WebIDL validation but cannot produce candidates with this
build.

Impact: the selected WPT suite covers constructor, `getConfiguration()`, and
`setConfiguration()` validation for ICE servers, ICE candidate pool size,
certificates, bundle policy, RTCP mux policy, and ICE transport policy. Media
candidate-gathering and media SDP RTCP-mux validation cases remain outside the
expected-pass set. Hosted peers behind managed NAT should configure a reachable
TURN UDP endpoint before native candidate gathering starts.

## Certificates

`RTCPeerConnection.generateCertificate()` and `RTCCertificate` are implemented
as native-backed WebRTC objects with generated PEM/key material, expiration,
and fingerprint accessors. The lifetime starts when the key has been generated, and
`expires` is the end of the X.509 certificate, in whole seconds. `RTCPeerConnection` validates expired certificates,
rejects `setConfiguration()` calls that change the certificate set, and passes
the first configured certificate into libdatachannel's `rtc::Configuration` so
the generated DTLS fingerprint appears in local SDP. A peer connection created
without certificates takes its own ECDSA certificate from a small stock that a
background thread fills. The first connection starts that thread, and a burst can
use up the stock. The certificate is then generated on the JavaScript thread, which
took about 2 ms the first time and 0.2 ms after that on Linux x64.

Certificate generation supports object-form ECDSA P-256 and RSA SHA-256
algorithms. String-form WebCrypto `AlgorithmIdentifier` values are rejected.
RSA keys use the public exponent 65537, the only one that WebRTC requires. Any
other `publicExponent` gives `NotSupportedError`; it may also be left out.
`generateCertificate()` always creates its keys outside the JavaScript thread. `expires` is limited to about 68
years, and the certificate reports the limited value.

libdatachannel accepts one certificate/key pair for a peer connection. The W3C
configuration dictionary allows a sequence of certificates, and WPT has a case
that expects all configured certificate fingerprints to appear in SDP. The
current binding preserves the JS-visible certificate set for W3C
`getConfiguration()`/`setConfiguration()` behavior but uses only the first
certificate for native DTLS identity.

Impact: the selected WPT suite covers certificate generation, unsupported
algorithm rejection, expiration validation, fingerprint object shape, and
certificate immutability in `setConfiguration()`, plus single-certificate SDP
fingerprint generation. The multi-certificate SDP fingerprint case remains
outside expected-pass until the binding has a defensible multi-certificate
strategy.

## Transport object surface

`RTCPeerConnection.sctp` is implemented as a data-channel-backed
`RTCSctpTransport` facade, with a minimal `RTCDtlsTransport` object available at
`sctp.transport`. The facade is created only when SDP contains an
`m=application` data section. It tracks `connecting`, `connected`, and `closed`
from peer/data-channel state, exposes the remote certificate through
`getRemoteCertificates()` while DTLS is connected, and exposes negotiated
`maxMessageSize` and post-connect `maxChannels` where the current native
binding can support them.
As in browsers, these transport facade objects are exposed from
`RTCPeerConnection.sctp` and related attributes rather than being publicly
constructible. The data-channel DTLS facade reports `"new"` until both local and
remote descriptions are present, then `"connecting"` until the data transport is
connected.

Impact: the selected WPT suite covers SCTP transport creation, state events,
`maxChannels`, and `maxMessageSize`. A minimal `RTCIceTransport` facade is
available at `sctp.transport.iceTransport`; it exposes ICE role, component,
state, gathering state, candidate accessors, selected candidate pair, and ICE
parameters from the data-channel peer-connection state.
`getSelectedCandidatePair()` uses native selection updates. The selected
pair is null before selection and after close. A remote peer-reflexive
candidate has an empty candidate string. Its address stays hidden unless
that address was supplied through `addIceCandidate()` for the same generation.
Transport events reflect changes as they occur. Adding a listener does not
replay earlier state transitions.

Impact: the selected WPT suite covers connected data-channel selected candidate
pairs, unconnected SCTP ICE transport behavior, data-channel disconnected
transport behavior after peer close, ICE restart transport-object identity for
data channels, and data-channel SCTP ICE transport gathering-state and
connected-state consistency. The pinned `RTCIceTransport.html?rest`
candidate-pair test has a runner shim for its `"completed"`/`"complete"`
gathering-state typo; the runtime keeps the WebRTC enum value `"complete"`.
Disconnected timing and media transport graph cases remain outside the current
expected-pass set.

## Remote peer closure

W3C reserves the `"closed"` connection and ICE connection states for
`close()` on the local object. libdatachannel instead reports `Closed` when the
remote peer ends DTLS/SCTP. The facade maps that report to the states Chrome
reaches after its peer closes: `connectionState` becomes `"failed"`,
`iceConnectionState` becomes `"disconnected"`, and `sctp.transport.state`
becomes `"closed"`. The local `signalingState` is unchanged. The native
transport is gone at that point, so `createOffer()` and
`setLocalDescription()` reject with `InvalidStateError`, and a new
`RTCPeerConnection` is needed to connect again.

Impact: Chrome stays `"connected"` and moves to `"disconnected"` after about 5
seconds and to `"failed"` after about 15 seconds, once ICE consent checks fail.
When a peer disappears without closing, `iceConnectionState` and
`connectionState` become `"disconnected"` after about 3 to 9 seconds. They
return to `"connected"` when the peer responds again, or become `"failed"`
about 30 seconds after its last response. Chrome gives up after about 15 seconds.
RFC 7675 sends each consent check once. An unanswered check is repeated every
second here, so that one lost packet is not reported as a lost peer. The
repeats only go to a peer that has stopped answering.
libdatachannel stops its transport at remote closure, so the facade reports
the terminal states as soon as the channels have closed, instead of reproducing
those timers. State change events fire only when the reported value changes, and
`close()` fires no state change events.

## Rejected data sections

A peer that answers with port 0 for the data section, or offers that later, ends the
data transport. As in Chrome, every channel fires `closing`, `error` and `close`,
`sctp` becomes `null`, and an offer without a usable data section gives an answer
without one. A new channel can be negotiated afterwards.

Impact: `negotiationneeded` fires when a new channel is created. Chrome also fires it
right after the rejection, although nothing is left to negotiate.

## Data channel closing

libdatachannel does not expose a native `closing` ready state. Calling
`RTCDataChannel.close()` sets the local channel's `readyState` to `"closing"`
immediately. If application data was queued in the same task, the facade
briefly delays the native SCTP close to allow delivery before reset. The
receiving channel dispatches `closing` when it observes the remote close.

Impact: local close behavior is browser-shaped in the JS layer. The current WPT
runner passes `RTCDataChannel-close.html`, including remote `closing`, repeated
open/send/close, and peer-close `RTCErrorEvent` cases.

Same-process channels use native SCTP for delivery and remote channel closure.
A close from the active binding remains effective during ICE restart. A copied
offer or matching stream ID alone cannot close an established channel.
Reciprocally paired peers still coordinate delivery timing. Closing one peer
before the SCTP handshake completes does not notify the other. Use separate
Node processes to exercise the transport without that coordination.

Explicit `RTCPeerConnection.close()` closes the peer and its channels
synchronously in JavaScript. The native teardown thread can defer transport
shutdown for up to 10 seconds to give sends already admitted to the native queue a
chance to reach SCTP, as they did with synchronous native sends before 0.2.3.
This is a best-effort handoff before the existing teardown. It does not wait for
SCTP drain, acknowledgments, or remote delivery. Congestion, transport failure,
or environment shutdown can still drop messages. Applications that need proof
of delivery must acknowledge the message before calling peer close.

On the receiver, terminal peer-state notifications use the same deferred
channel close path as a native channel-close notification. This lets messages
already queued for JavaScript dispatch run before the channel's terminal
`error` and `close` events.

## Incoming data channel event timing

libdatachannel can report an incoming data channel and its first channel events
from native callbacks before browser-style JS event handlers have been attached.
The JS facade queues incoming `datachannel` announcements and holds early
`open`/`message`/`close` events for that channel until after the
`datachannel` event has been dispatched.

Impact: this is the EventTarget timing layer required for WPT-compatible
ordering. The current runner passes full `RTCPeerConnection-ondatachannel.html`,
including the cases that close or send from inside the `datachannel` handler.

## Event dispatch and listener errors

The facade's `EventTarget` supports function/object listeners, `once`, `signal`,
capture identity, `stopImmediatePropagation()`, and removal during dispatch. An
`on*` handler runs in the order in which it was set among the listeners. Targets
have no DOM tree, so capture and `stopPropagation()` have no effect. Passive
listeners are not implemented, and events have no `timeStamp`, `eventPhase` or
`isTrusted`.

`dispatchEvent()` accepts events created with the global `Event` and
`MessageEvent` classes. `stopImmediatePropagation()` stops these too, unless it was
called before the dispatch.
The events that this package fires are its own classes. `instanceof` accepts them
as `Event`, but not as `MessageEvent`. The peer connection, its channels and its
transports are `EventTarget` instances, and `RTCError` is a `DOMException`. The
methods of the global classes can't be applied to them. `Event`, `EventTarget` and
`MessageEvent` are exported as TypeScript types only.

Listener exceptions do not interrupt other listeners, message batches, or peer
shutdown. They are reported on Node's next-tick queue as uncaught exceptions,
preserving Node's normal process error handling. Browsers instead report them
through their global error reporting mechanism. Applications must handle errors
inside their callbacks if they want to keep the process running.

## Worker-transferable data channels

Browser WebRTC exposes worker transfer behavior for `RTCDataChannel` through the
structured clone/transfer machinery. The current Node facade does not implement
transferable `RTCDataChannel` objects or a Worker-backed channel owner model.

Impact: worker and transferable data-channel WPT files remain outside
expected-pass, including `RTCDataChannel-worker*.js`,
`RTCDataChannel-worker-GC.html`, and `transfer-datachannel.html`.

## bufferedAmount

libdatachannel reports bytes buffered in its SCTP transport queue. W3C
`bufferedAmount` increases synchronously for every `send()` call and decreases
later. The JS facade maintains its own W3C-style counter and does not surface
native buffered-amount-low callbacks directly because they are based on
libdatachannel's transport queue and can race the JS-visible counter. Bytes
handed to native stay counted while native `bufferedAmount` still reports them,
so high-throughput send loops see backpressure while preserving synchronous W3C
increases.

The native drain guard also includes payloads queued for the environment's send
worker until their handoff to SCTP finishes. Native low-water callbacks and a
native event for an emptied send-worker backlog schedule a single check after
the current task. A 10 ms poll covers partial progress between those events.
For paired same-process channels, receipts track outstanding delivery for
graceful close. Only the scheduled check decreases the native-backed counter,
so delayed receipts cannot drain newer sends. The final paired message yields
until the worker releases the last bytes or a new send starts another burst.
Earlier messages also yield when a low-water event is due, allowing promise
continuations to attach listeners.

Impact: this is intentionally shimmed in JS. The current WPT runner passes
`RTCDataChannel-bufferedAmount.html`.

## End-of-candidates

libdatachannel candidate callbacks do not directly match browser
`icecandidate` event end-of-candidates semantics. When gathering finishes, the
JS facade synthesizes an `icecandidate` event whose candidate string is empty,
then a final event with `candidate === null` when gathering reaches `complete`.

Generated candidates and plain dictionaries share the signaling operations
queue. Set the remote description before adding candidates, including when
both peers are in the same process. Apply each peer's local description
explicitly. Passing an answer to another peer does not apply it locally.

Impact: the selected WPT suite now covers candidate target validation, SDP
candidate insertion, and end-of-candidates mutation in
`RTCPeerConnection-addIceCandidate.html`. Operations-chain timing and
media-transceiver connection setup remain outside the selected scope.

## ICE candidate errors

`RTCPeerConnectionIceErrorEvent` and the `onicecandidateerror` handler
attribute are exposed. When gathering starts, the peer fires one
`icecandidateerror` event for each configured `stuns:`, `turns:` or
`turn:...?transport=tcp` URL, with `errorCode` 701, because this build cannot use
them. A local socket bind failure also produces a 701 event during gathering.
This is an extension with an empty URL and null address and port because there
is no server or bound socket to identify. libdatachannel does not report other
failures, such as an unreachable server or rejected TURN credentials.

Impact: constructor, handler-attribute and unsupported-URL behavior are covered
locally, while
`RTCPeerConnection-onicecandidateerror.https.html` remains outside the selected
expected-pass WPT set until native ICE-server error events are available.

## ICE restart

`restartIce()` and `createOffer({ iceRestart: true })` start a new ICE
generation with new credentials, candidates and the current configuration. The
connected generation carries data until the new one connects, so channels stay
open, and a connection can move after either peer changes network. A restart
from the remote peer is answered the same way. If the new generation cannot
connect, the previous one stays in use.

Impact:

- The restart has to begin before `iceConnectionState` becomes `"failed"`.
  libdatachannel closes its transports at that point, about 30 seconds after the
  last response from the peer. Restart on `"disconnected"`, or create a new
  `RTCPeerConnection`. Browsers can restart after `"failed"`.
- `iceConnectionState` keeps its value during a restart instead of returning to
  `"checking"`.
- Peers with `enableIceUdpMux` or a single-port `portRange` cannot run two
  generations on their port. They complete the signaling, but keep the
  credentials and the path in use. A restart cannot recover their connection.
- A restart cannot move the connection to another peer. A remote description with
  a different DTLS fingerprint is rejected with an `OperationError`, and the
  connection stays with the current peer. Browsers start a new DTLS connection.
- Before the first answer, `createOffer({ iceRestart: true })` returns an offer
  with the same credentials and candidates. Browsers create new ones.

WPT cases that need media remain outside the current expected-pass set.

## SCTP stream limit

The audited libdatachannel commit negotiates up to 1024 SCTP streams internally.
The facade reports `RTCSctpTransport.maxChannels` once the local SCTP
association connects. Until then, a negotiated channel may request an ID up
to 65534. If the negotiated limit excludes that ID, the channel closes with a
`data-channel-failure` error followed by a `close` event. Once connected,
`createDataChannel()` throws `OperationError` for a negotiated ID greater than
or equal to `maxChannels`.

Impact: the selected WPT suite covers the construction-time negotiated id
`65534` case. Functional high-id transport cases remain outside expected-pass
unless libdatachannel is configured or changed to support the larger range.
Full `RTCDataChannel-id.html` coverage now passes; the JS facade assigns
browser-visible IDs when a remote answer determines the DTLS role before
libdatachannel exposes a native stream id.

## Event and promise timing

Native libdatachannel callbacks run on internal worker threads. The addon uses a
Node-API thread-safe function and the JS facade dispatches DOM-style events on
the Node thread. Some exact browser task-source ordering is still being aligned
with WPT.

Impact: high-level negotiation and data-channel messaging work; precise timing
tests remain gated by the WPT harness.
