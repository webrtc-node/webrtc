# Contributing

Thanks for improving `@webrtc-node/webrtc`, the data-channel-first WebRTC
package for Node.js. This project targets browser-compatible
`RTCPeerConnection` and `RTCDataChannel` behavior, with selected WPT coverage
as the compatibility contract.

## Ways to help

- Report a bug with the [bug report form](https://github.com/webrtc-node/webrtc/issues/new/choose).
  A short script that reproduces it is the most useful part.
- Pick an issue labeled
  [good first issue](https://github.com/webrtc-node/webrtc/labels/good%20first%20issue) or
  [help wanted](https://github.com/webrtc-node/webrtc/labels/help%20wanted).
- Small fixes and documentation improvements can go straight to a pull
  request. For a new API, a behavior change or a large refactoring, open an
  issue first so that we can agree on the approach.

Report security problems privately, as described in the
[security policy](SECURITY.md), not in an issue or pull request.

## Scope

The package scope is `RTCPeerConnection` plus `RTCDataChannel`. Do not add
media tracks, transceivers, RTP sender/receiver APIs, media stats, DTMF, or browser
device APIs.

Transport defects often belong to libdatachannel, libjuice or usrsctp. Report
them here if you are not sure.

## Development Setup

Follow the [development setup](docs/development.md#setup) to install dependencies
and build the addon. `npm run doctor` shows what is missing on your machine.

Documentation and TypeScript tooling changes don't need the native build. After
`npm ci`, run `npm run verify:fast` to check them.

## Validation

Run `npm run verify -- --changed` to run the checks that match your change, or
choose them from the [local checks](docs/development.md#local-checks). For
WebRTC facade or WPT harness changes, run the
[WPT smoke checks](docs/conformance.md#running-wpt). Use the
[Conformance workflow](docs/conformance.md#github-actions) to validate the full
selected suite.

## Pull Requests

- Keep changes scoped to one behavior or API area.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit
  messages and the pull request title, such as `fix: close channels in order`.
- [Sign your commits](https://docs.github.com/en/authentication/managing-commit-signature-verification)
  so that GitHub shows them as "Verified". An SSH key is enough.
- Run `npm run format` for Biome-managed files before pushing.
- Update `index.d.ts` when runtime exports or public types change.
- Update `wpt-manifest.json` and docs when conformance status changes.
- Add or update `test/*.test.js` coverage for regressions.
- Document intentional WebRTC divergences in `docs/divergences.md`.

GitHub can hold the checks of a first contribution until a maintainer approves
them. macOS jobs can wait a long time for a runner. Neither needs anything from
you.
