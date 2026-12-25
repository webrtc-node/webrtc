# Installation

```sh
npm install @webrtc-node/webrtc
```

The package has no install script. Its binary comes from an optional dependency
for your platform, such as `@webrtc-node/webrtc-linux-x64-glibc`. npm, pnpm,
Yarn (`node_modules` and Plug'n'Play) and Bun install the matching one.

## Platform requirements

| Platform    | Architectures | Requires                                                                 |
| ----------- | ------------- | ------------------------------------------------------------------------ |
| Linux glibc | x64, arm64    | glibc 2.31 and libstdc++ from GCC 9, as in Debian 11 or Ubuntu 20.04     |
| Linux musl  | x64, arm64    | musl from Alpine 3.20, with the `libstdc++` package (in `node:*-alpine`) |
| macOS       | x64, arm64    | macOS 11, or the oldest version that your Node.js release supports       |
| Windows     | x64, arm64    | Windows 10 or Windows Server 2016                                        |

RHEL 8 and its derivatives have glibc 2.28, which is too old for the prebuilt
binary. Use RHEL 9 or another newer system.

To use another platform, build the addon from a source checkout and point the
package at it. See [Native binaries](development.md#native-binaries).

```sh
WEBRTC_NODE_NATIVE_PATH=/opt/webrtc_node.node node server.js
```

## Containers

Install inside the image that runs the application. A `node_modules` directory
copied from macOS, Windows or a different libc has the wrong binary, and the
error message names the package that it found. Exclude `node_modules` in
`.dockerignore`.

## Bundlers

A bundler cannot include the native binary. Keep the package external and
install it beside the bundle.

| Tool    | Setting                                                                |
| ------- | ---------------------------------------------------------------------- |
| esbuild | `--external:@webrtc-node/webrtc`                                       |
| webpack | `externals: { "@webrtc-node/webrtc": "commonjs @webrtc-node/webrtc" }` |
| Rollup  | `external: ["@webrtc-node/webrtc"]`                                    |
| Vite    | `ssr: { external: ["@webrtc-node/webrtc"] }`                           |
| Next.js | `serverExternalPackages: ["@webrtc-node/webrtc"]`                      |

Tools that trace files to build a small deployment, such as `@vercel/nft` and
the Next.js standalone output, do not find the platform package. Add
`node_modules/@webrtc-node/**` to the files that they include.

## Process lifetime

An open peer connection keeps Node.js running, like an open socket, until you
call `close()` or the connection fails. Node.js also stays up while candidates
gather and while an applied offer and answer connect. Without a usable network
path, that ends in the `failed` state after about 40 seconds. A peer that is
still waiting for an answer does not keep Node.js running.

If a script does not exit, look for a peer that was not closed. `process.exit()`
ends the process regardless.
