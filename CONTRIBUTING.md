# Contributing

Thanks for improving `@webrtc-node/webrtc`, the data-channel-first WebRTC
package for Node.js. This project targets browser-compatible
`RTCPeerConnection` and `RTCDataChannel` behavior, with selected WPT coverage
as the compatibility contract.

## Development Setup

Follow the [development setup](docs/development.md#setup) to install dependencies
and build the addon.

## Validation

Choose the [local checks](docs/development.md#local-checks) that match your
change. For WebRTC facade or WPT harness changes, run the
[WPT smoke checks](docs/conformance.md#running-wpt). Use the
[Conformance workflow](docs/conformance.md#github-actions) to validate the full
selected suite.

## Pull Requests

- Keep changes scoped to one behavior or API area.
- Run `npm run format` for Biome-managed files before pushing.
- Update `index.d.ts` when runtime exports or public types change.
- Update `wpt-manifest.json` and docs when conformance status changes.
- Add or update `test/*.test.js` coverage for regressions.
- Document intentional WebRTC divergences in `docs/divergences.md`.

The package scope is `RTCPeerConnection` plus `RTCDataChannel`. Do not add
media tracks, transceivers, RTP sender/receiver APIs, media stats, DTMF, or browser
device APIs.
