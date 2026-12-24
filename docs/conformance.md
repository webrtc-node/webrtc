# Conformance

The compatibility target for `@webrtc-node/webrtc` is the selected WPT subset
in `wpt-manifest.json`. Real-browser wire interoperability is checked
separately with `npm run e2e:chrome`; WPT remains the API semantics contract.
This project targets the WebRTC data-channel profile exposed through
`RTCPeerConnection` and `RTCDataChannel`.

The Conformance workflow requires all **672 selected WPT subtests** to pass on
Linux, macOS, and Windows across Node 20, 22, 24, and 26. Ordinary push and
pull-request CI runs the faster smoke checks listed in the manifest.

## Selected Scope

Expected-pass coverage currently includes:

- Both variants of the candidate exchange protocol tests, including one-way
  trickle, peer-reflexive candidate privacy and local candidate event ordering.
- `RTCPeerConnection` construction, descriptions, signaling state, ICE state,
  ICE candidates, and data-channel negotiation
- `RTCDataChannel` construction, id assignment, negotiated channels, ready
  state, open/message/close/error behavior, send variants, binary type, and
  buffered amount behavior
- WebRTC-shaped constructors and events such as `RTCSessionDescription`,
  `RTCIceCandidate`, `RTCDataChannelEvent`, and ICE events

Out-of-scope WPT areas are grouped in the manifest as `notApplicable`,
`needsShim`, or `expectedFail`. Media and RTP APIs are outside this package's
public scope.

This project should not be described as fully browser/WebRTC compliant. The
supported claim is: W3C-style peer-connection and data-channel behavior for
Node.js, backed by a selected WPT conformance suite.

## Running WPT

Build the addon with the [development setup](development.md#setup) before
running WPT selection or smoke checks. WPT uses the ignored `wpt/` cache by
default. Set `WPT_DIR` to use another checkout at the pinned revision.

```sh
npm run wpt:ensure
npm run wpt:selection:check
npm run wpt:smoke
npm run wpt:smoke:check
```

For focused debugging, pass a file or an exact `file#subtest` selector.

```sh
npm run wpt:test -- webrtc/RTCDataChannel-close.html
npm run wpt:test -- "webrtc/RTCDataChannel-send.html#Datachannel should be able to send simple string and receive as string"
```

A bare file uses every selected query variant with its manifest filters. Add
the query, such as `?interop-2026`, to select one variant.

`wpt:test` writes `wpt-results.json`. The runner applies the browser shims
listed in the manifest to the pinned WPT tests.

## GitHub Actions

Run the full selected suite in the
[Conformance workflow](../.github/workflows/conformance.yml), which runs
manually and weekly. The Release workflow also calls it on the release commit
before publishing. Use focused targets and smoke checks for local validation.
Full local runs require an explicit request.

One job per operating system builds the Node-API addon once and tests it with
Node 24, 20, 22 and 26 in turn. A failure on one version does not stop the
others.

Each version discovers tests once, verifies the selected identities against
the manifest and shares that temporary list across three shards. Files that
share setup run in one process. Isolated subtests keep separate workers.
The scheduler distributes the long GC probes and large send-and-close cases
by relative cost before balancing the remaining file groups by test count.
The report includes discovery time and each shard's count and elapsed time.

The harness awaits asynchronous cleanup callbacks and yields to the event loop
after closing peers and requesting garbage collection. For diagnostics,
`WPT_CLEANUP_DELAY_MS` and `WPT_WORKER_DELAY_MS` can add settling time.
Both default to zero. Test and worker deadlines are independent of these delays.

Both `wpt:check:strict` and `wpt:smoke:check` require
each expected file, query variant and subtest name to appear exactly once
and pass without worker retries. Result order can vary. For focused runs,
use `npm run wpt:check -- --expected-total N` with the expected count.

For runner-specific debugging, set `selector` to a file or `file#subtest` and
choose the runner, Node version, and number of attempts. The job stops at the
first failure and uploads the attempt results. Leave `selector` empty for the
full matrix.
