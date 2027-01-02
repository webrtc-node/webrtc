# Architecture

`@webrtc-node/webrtc` is intentionally split between a thin native layer and a
browser-compatible JavaScript facade.

## Native Addon

The addon keeps one translation unit and one Node-API registration point in
`src/native/addon.cc`. Its private headers keep native handles and callbacks
inside the binding. Avoid direct V8 or NAN APIs to preserve Node-API compatibility.

| Native file                                  | Ownership                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| `environment.hpp`                            | Per-environment queues, certificate pool and cleanup ordering.          |
| `event_dispatcher.hpp`                       | Thread-safe function lifetime, pending announcements and event batches. |
| `peer_binding.hpp`, `peer_teardown.hpp`      | Peer handles, channel lookup, callback shutdown and asynchronous close. |
| `channel_binding.hpp`, `channel_backlog.hpp` | One native channel, payload admission and charges through handoff.      |
| `ice_udp_mux.hpp`                            | UDP mux registration, callbacks and listener teardown.                  |

Native callbacks never call JavaScript directly from `libdatachannel` callback
threads. They dispatch back to Node through a thread-safe function.

The thread-safe function holds its callback until shutdown. The callback
uses a weak reference to the peer so an abandoned, inactive peer can be
collected. It keeps strong references to targets with observable handlers,
peers with pending operations and channels with deferred sends. Channels
hold their peer strongly. Drain tasks keep channels alive through native
handoff, even for empty messages. Removing listeners, completing work or
closing the peer releases the corresponding references. See the WebRTC
collection rules for [peers](https://www.w3.org/TR/webrtc/#garbage-collection)
and [channels](https://www.w3.org/TR/webrtc/#garbage-collection-0).

The function does not keep the process running while a peer waits for its
remote side. The following hold the event loop:

- Candidate gathering, until it completes, the native transport closes or
  `close()` is called.
- Connecting after an offer and answer are applied, until the data transport
  connects or fails. ICE gives up after about 40 seconds without a working
  candidate pair, and the hold ends after 60 seconds in any case.
- An open connection, until `close()` is called or the connection fails. A
  collected peer releases its hold.
- Delivery between two peers in the same process, for up to one second after
  the sender's bytes drain.

The native ICE UDP mux wrapper follows the same rule and unregisters its
callback before releasing the dispatcher. Environment cleanup closes remaining
listeners before libdatachannel global cleanup.

Each Node environment owns its constructor references, peers, and UDP mux
listeners. Worker shutdown closes only that environment's resources; global
libdatachannel cleanup waits until the last environment exits. The typed
thread-safe dispatcher also reclaims queued payloads when Node can no longer
run JavaScript. A `napi_closing` result retires the dispatcher handle immediately,
including its release operation, because Node has consumed that acquisition.
The build enables node-addon-api's
`NODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS` handling for callbacks interrupted by
Worker termination.

Environment cleanup runs before Node's thread-safe function cleanup hooks, so
native producers stop while their dispatcher handles are still valid. Peer close
runs its teardown on at most four worker threads. A teardown mostly waits for
its remote side, up to 5 seconds when that side has vanished, so it runs as
short steps and holds no thread between them. Idle workers exit after 2 seconds.
Environment cleanup starts the teardown of every open peer before it waits, then
joins every worker, including thread-local destruction, before releasing the
final libdatachannel environment.

An explicit `process.exit()` can skip Node-API environment cleanup. The
binding also joins the default certificate worker synchronously on the
process `exit` event so signing finishes before OpenSSL shuts down.
`generateCertificate()` runs on the libuv thread pool. The same event cancels its
waiting jobs and waits for the running ones.

A lazy native send worker belongs to each environment. It processes each
channel's string and binary payloads in FIFO order, serves busy channels in
turn, and never calls JavaScript directly. Environment
cleanup joins the worker after the teardowns, because peers that were closed
before still hand off their last messages. Explicit peer close disables callbacks and new sends immediately.
The peer's teardown gives already admitted sends up to 10 seconds from close
to reach libdatachannel before continuing transport teardown. The shared worker
keeps FIFO order and skips expired jobs. The peer's wait ends as soon as its
own jobs finish or are discarded. GC and environment cleanup cancel unstarted
work of peers that are still open without granting a handoff window. Individual channel close is queued
behind previously accepted sends, including empty messages.

Native peer methods reject calls after shutdown, and failed peer construction
surfaces a JavaScript error. The facade aborts queued offer/answer creation and
candidate additions when the peer closes, leaving those promises pending as
required by WebRTC.

## JavaScript Facade

The public objects keep their class identities and own the per-instance state.
Their methods delegate to internal functions that take the owning peer or channel.

| Directory            | Responsibilities                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `src/signaling/`     | Serialize peer operations, settle idle callbacks, commit or roll back descriptions, and track ICE candidates.                   |
| `src/channel/`       | Allocate stream IDs, register native bindings, admit sends, account for buffered bytes, dispatch messages and coordinate close. |
| `src/compatibility/` | Match reciprocal local SDP owners, coordinate same-process teardown and track paired message receipts.                          |

The compatibility code coordinates event order for peers in one JavaScript
environment. A copied description alone cannot establish a reciprocal match.
Only native endpoints can open channels and carry payloads. Keep cross-process
tests when changing pairing so they exercise SCTP independently of these hints.

The TypeScript modules in `src/` implement the W3C-facing behavior, with the
public exports in `src/index.ts`:

- WebIDL-style conversions
- DOM-style `EventTarget` behavior
- promise timing and operations-chain behavior
- WebRTC state mapping
- `DOMException`-style errors
- data-channel message, open, close, and buffered amount semantics

Keep browser-compatible behavior in JavaScript unless native behavior is
required for correctness.

Offer/answer creation, description application, and ICE candidate additions share
a per-peer operations queue. Each operation validates signaling state when its
turn begins, using arguments converted when the method was called. A failed
operation releases the next one; closing the peer leaves active and queued
promises pending. Internal replay of buffered same-process ICE candidates stays
within the active operation to avoid waiting on its own queue.

Configuration conversion snapshots dictionary members and consumes iterable
sequences once, closing iterators when element conversion fails. Validation
finishes before the stored configuration changes. Candidate SDP insertion rejects
embedded control characters and writes a single canonical candidate line, so a
candidate string cannot inject additional SDP attributes.

Event dispatch reports listener exceptions asynchronously through Node so they
do not unwind cleanup or message-delivery code. Binary input conversion uses
intrinsic buffer/view metadata across JavaScript realms. Detached inputs produce
empty messages; shared and resizable inputs fail before queue admission,
following WebIDL buffer-source conversion.

Peers in the same process use the same native transport as peers in separate
processes. Only a native incoming channel can trigger `datachannel`. An SDP
data section alone cannot open a channel. Same-process pairing coordinates
event order and graceful send drain. Each channel receives remote closure
through its native binding, including during ICE restart.

String and binary sends validate their state and size, copy the JavaScript
payload, and enqueue native work before returning. SCTP, DTLS, and socket sends
run on the native send worker. Payload conversion and copying still consume
JavaScript-thread time. This addresses the synchronous transport work described
in [the send-burst latency report](https://github.com/webrtc-node/webrtc/issues/46).

Each data channel keeps its accepted payloads in its own backlog, limited to
64 MiB with a fixed 64-byte charge per message so empty messages stay bounded.
Deferred Blob reads and messages queued behind them share this limit with the
native backlog. libdatachannel queues what SCTP cannot send yet without a limit,
so a message stays charged after its handoff until SCTP has sent it. Otherwise a
stalled network would let the queue grow without end. libdatachannel reports both the
bytes and the number of messages that wait, because empty messages have no bytes to
count. The facade checks remaining capacity before copying binary views and releases
its reservation on handoff, failure or cancellation.
Only payload bytes contribute to the public `bufferedAmount`.
The send worker runs at most one drain job per busy channel; each turn hands up
to 256 messages or 1 MiB to SCTP (or one larger message), then re-queues the channel behind other
channels' work. The job count therefore scales with busy channels rather than
messages, and one channel's backlog cannot make another channel's `send()`
fail. State, size, and backlog capacity are checked before allocating the native
payload copy. A send that exceeds the limit throws `OperationError` without
increasing the public `bufferedAmount`. Close is recorded in the backlog and runs
after every previously accepted send. Native `bufferedAmount` includes pending send payloads
until their handoff to SCTP completes, so the facade cannot mistake an
unprocessed send for an empty transport. When a channel's backlog empties, the
worker emits a drain event that lets the facade update `bufferedAmount` without
waiting for its fallback poll. Later transport failures
are dispatched through the existing data-channel error event path.

The worker queue lives in `src/native/send_queue.hpp`. Its native regression
tests hold the worker behind a gate to verify capacity limits, payload
admission, close ordering, and shutdown without timing-dependent load.

Incoming messages are batched per peer. A batch crosses into JavaScript as a
`Uint32Array` of channel ids plus an array of payloads, so each message costs a
single element store. Binary payloads up to 16 KiB are copied into ordinary
`ArrayBuffer`s; larger payloads are handed over as external buffers without a
copy.

The receive scheduler visits ready channels on the same peer in round-robin
order. It posts up to eight separate callbacks and checks a cooperative 0.5 ms
budget before starting another delivery. A running listener can exceed the
budget. Each callback dispatches one message, so next ticks and nested promises
can replace handlers or close the peer before the next delivery. An immediate
posted by a listener can run after other callbacks in that window. A paired
receipt that needs a sender drain check resumes in a later turn.

Received messages wait in the native batch and in the channel queues until their
event is dispatched. When either holds 16 MiB for one peer, including a fixed
charge per message, the binding pauses that peer's SCTP association and resumes
it at half that size. Reliable messages are never dropped: they stay in the 1 MiB
SCTP receive buffer and then at the sender, whose `bufferedAmount` stops falling.
All channels of a peer share the association, so one slow handler holds back all
of them. Other peers are unaffected.

A channel without a `datachannel` listener waits for one, with its messages. If it
closes without messages, it is dropped at once. If it closes with messages, it
counts towards the 16 MiB. When that limit is reached, closed channels are dropped,
oldest first, before the peer is paused. Open channels are never dropped.

An incoming channel can produce callbacks before JavaScript receives its
`datachannel` announcement. The dispatcher tracks incoming binding IDs from
callback registration until it delivers the announcement. The facade buffers
early events for these bindings in arrival order. Once a channel unregisters,
late callbacks are discarded even if another channel reuses its SCTP stream.

The typed `nonstandard` namespace is the boundary for the small set of
libdatachannel-specific operations exposed for advanced integrations. It does
not change the standard facade and does not expose the complete native API.

## Type Declarations

`index.d.ts` describes the public API. It is written by hand rather than generated
so it carries only W3C-shaped types, not the facade internals.
`test/declarations.ts` checks at compile time that every exported class in `src/`
conforms to it; `npm run types:check` runs that check. Any runtime API change
must update the declarations and `scripts/check-api-surface.js` as needed.
The runtime check reads value symbols through the installed TypeScript compiler
and obtains the channel, transports and selected ICE pair from connected peers
in separate Node environments.

## Scope Boundary

The public scope is `RTCPeerConnection` plus `RTCDataChannel` for the WebRTC
data-channel profile. Media tracks, transceivers, RTP sender/receiver APIs,
media stats, DTMF, and capture devices are not implemented.
