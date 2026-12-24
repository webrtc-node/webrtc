"use strict";

const path = require("node:path");

// Read the compiler's value symbols so generics, overloads, type-only
// exports and nested declaration signatures need no text parsing.
async function declaredSurface(root = path.resolve(__dirname, "..")) {
  const { API, SymbolFlags } = await import("typescript/sync");
  const config = path.join(root, "tsconfig.declarations.json");
  const compiler = new API();
  let snapshot;
  function values(symbols) {
    return new Set(
      Array.from(symbols ?? [])
        .filter((symbol) => symbol.flags & SymbolFlags.Value)
        .map((symbol) => symbol.name),
    );
  }
  try {
    snapshot = compiler.createSnapshot({ openProjects: [config] });
    const { program, checker } = snapshot.getConfiguredProject(config);
    const file = program.getSourceFile(path.join(root, "index.d.ts"));
    if (!file || program.getSyntacticDiagnostics(file.fileName).length)
      throw new Error("Cannot read public TypeScript declarations");
    const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(file));
    const classes = new Map();
    for (const symbol of exported) {
      if (!(symbol.flags & SymbolFlags.Class)) continue;
      const staticMembers = values(symbol.getExports()?.values());
      staticMembers.delete("prototype");
      classes.set(symbol.name, {
        staticMembers,
        instanceMembers: values(symbol.getMembers()?.values()),
      });
    }
    const namespace = exported.find(({ name }) => name === "nonstandard");
    if (!namespace || classes.size === 0)
      throw new Error("Missing public classes or nonstandard namespace");
    return {
      classes,
      exports: values(exported),
      nonstandard: values(checker.getExportsOfModule(namespace)),
    };
  } finally {
    snapshot?.dispose();
    compiler.close();
  }
}

function checkExports(label, declared, runtime) {
  for (const name of declared) {
    if (!Object.hasOwn(runtime, name)) throw new Error(`${label}.${name} is missing at runtime`);
  }
  for (const name of Object.keys(runtime)) {
    if (!declared.has(name)) throw new Error(`${label}.${name} is missing from index.d.ts`);
  }
}

function checkClasses(classes, api, instances) {
  for (const [className, members] of classes) {
    const ctor = api[className];
    if (typeof ctor !== "function") throw new Error(`${className} is not a constructor at runtime`);
    for (const member of members.staticMembers) {
      if (!(member in ctor))
        throw new Error(`${className}.${member} is declared but missing at runtime`);
    }
    const instance = instances[className];
    if (!(instance instanceof ctor)) throw new Error(`Invalid runtime sample for ${className}`);
    for (const member of members.instanceMembers) {
      if (!(member in instance))
        throw new Error(`${className}#${member} is declared but missing at runtime`);
    }
  }
}

async function main() {
  const surface = await declaredSurface();
  const api = require("..");
  checkExports("exports", surface.exports, api);
  checkExports("nonstandard", surface.nonstandard, api.nonstandard);
  const { connectRemotePeer } = require("../test/fixtures/remote-datachannel");
  const { peerConnection, channel, close } = await connectRemotePeer();
  try {
    const sctpTransport = peerConnection.sctp;
    const dtlsTransport = sctpTransport.transport;
    const iceTransport = dtlsTransport.iceTransport;
    const candidatePair = iceTransport.getSelectedCandidatePair();
    if (!candidatePair) throw new Error("Connected ICE transport has no selected pair");
    checkClasses(surface.classes, api, {
      Event: new api.Event("surface-check"),
      MessageEvent: new api.MessageEvent("message", { data: "surface-check" }),
      EventTarget: new api.EventTarget(),
      RTCSessionDescription: peerConnection.localDescription,
      RTCIceCandidate: candidatePair.local,
      RTCIceCandidatePair: candidatePair,
      RTCCertificate: await api.RTCPeerConnection.generateCertificate({
        name: "ECDSA",
        namedCurve: "P-256",
      }),
      RTCDataChannel: channel,
      RTCDataChannelEvent: new api.RTCDataChannelEvent("datachannel", { channel }),
      RTCPeerConnectionIceEvent: new api.RTCPeerConnectionIceEvent("icecandidate"),
      RTCPeerConnectionIceErrorEvent: new api.RTCPeerConnectionIceErrorEvent("icecandidateerror"),
      RTCError: new api.RTCError({ errorDetail: "data-channel-failure" }),
      RTCErrorEvent: new api.RTCErrorEvent("error"),
      RTCDtlsTransport: dtlsTransport,
      RTCIceTransport: iceTransport,
      RTCSctpTransport: sctpTransport,
      RTCPeerConnection: peerConnection,
    });
  } finally {
    await close();
  }
  console.log(
    `API surface verified: ${surface.classes.size} classes, ${surface.nonstandard.size} nonstandard members`,
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error("API surface check failed", error);
    process.exitCode = 1;
  });
}

module.exports = { declaredSurface, checkExports, checkClasses };
