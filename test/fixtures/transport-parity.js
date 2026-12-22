"use strict";

const { createHash } = require("node:crypto");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { RTCPeerConnection } = require("../..");

function endpoint() {
  let peer;
  let channel;
  let control;
  let confirmed = false;
  let initial;
  const events = [];
  const candidates = [];
  const messages = [];
  const changes = [];
  const selections = [];
  let observedIce;
  function observeIce() {
    const ice = peer.sctp?.transport.iceTransport;
    if (!ice || observedIce === ice) return;
    observedIce = ice;
    const record = (type) =>
      changes.push([
        type,
        ice.state,
        peer.iceConnectionState,
        Boolean(ice.getSelectedCandidatePair()),
        peer.connectionState,
      ]);
    ice.onselectedcandidatepairchange = () => {
      const pair = ice.getSelectedCandidatePair();
      const key =
        pair &&
        [pair.local, pair.remote].map((c) => [
          c.type,
          c.protocol,
          c.address,
          c.port,
          c.usernameFragment,
        ]);
      selections.push(createHash("sha256").update(JSON.stringify(key)).digest("hex"));
      record("pair");
    };
    ice.onstatechange = () => record("transport");
    peer.oniceconnectionstatechange = () => record("ice");
    peer.onconnectionstatechange = () => record("peer");
  }

  function observe(dc) {
    channel = dc;
    dc.onopen = () => events.push("open");
    dc.onclosing = () => events.push("closing");
    dc.onclose = () => events.push("close");
    dc.onmessage = ({ data }) =>
      messages.push(typeof data === "string" ? data : [...new Uint8Array(data)]);
  }

  function snapshot() {
    return {
      pid: process.pid,
      id: channel?.id,
      connection: peer.connectionState,
      state: channel?.readyState ?? null,
      registered: Boolean(channel && peer._channels.has(channel._native.bindingId)),
      nativeOpen: Boolean(channel?._native.isOpen && channel._native.bindingId > 0),
      // Use the native pair as an independent transport control.
      selected: Boolean(peer._native?.selectedCandidatePair()?.remote),
      ice: peer.iceConnectionState,
      events: [...events],
      messages: [...messages],
    };
  }

  async function until(condition) {
    const end = Date.now() + 15000;
    while (!condition()) {
      if (Date.now() >= end)
        throw new Error(`Timed out waiting for transport: ${JSON.stringify(snapshot())}`);
      await delay(5);
    }
  }

  return async (command, data) => {
    switch (command) {
      case "start": {
        peer = new RTCPeerConnection({
          iceServers: [],
          iceTransportPolicy: data.relay ? "relay" : "all",
        });
        peer.onsignalingstatechange = () => {
          if (data.observeIce) observeIce();
          if (peer.localDescription) initial ??= peer.localDescription.toJSON();
        };
        peer.onicecandidate = ({ candidate }) => {
          if (candidate) candidates.push(candidate.toJSON());
        };
        peer.ondatachannel = (event) => {
          events.push("datachannel");
          observe(event.channel);
        };
        if (data.negotiated || data.offerer) {
          observe(
            peer.createDataChannel("parity", data.negotiated ? { negotiated: true, id: 2 } : {}),
          );
        }
        return process.pid;
      }
      case "description":
        await peer.setLocalDescription();
        await until(() => peer.iceGatheringState === "complete");
        return data.delayed ? initial : peer.localDescription.toJSON();
      case "remote":
        return peer.setRemoteDescription(data);
      case "candidates":
        await until(() => candidates.length > 0);
        return candidates;
      case "trickle":
        for (const candidate of data) await peer.addIceCandidate(candidate);
        return;
      case "probe":
        try {
          channel.send("early");
          return "accepted";
        } catch (error) {
          return error.name;
        }
      case "open":
        await until(
          () =>
            events.includes("open") &&
            snapshot().selected &&
            ["connected", "completed"].includes(peer.iceConnectionState),
        );
        return snapshot();
      case "rollback":
        return peer.setLocalDescription({ type: "rollback" });
      case "transport": {
        const dtls = peer.sctp.transport;
        const ice = dtls.iceTransport;
        const pair = ice.getSelectedCandidatePair();
        const hash = (value) => createHash("sha256").update(value).digest("hex");
        return {
          signaling: peer.signalingState,
          candidates: ice.getLocalCandidates().map((c) => hash(c.candidate)),
          remote: ice.getRemoteCandidates().map((c) => hash(c.candidate)),
          pair: pair && [hash(pair.local.candidate), hash(pair.remote.candidate)],
          certificates: dtls.getRemoteCertificates().map((cert) => hash(new Uint8Array(cert))),
        };
      }
      case "observeIce":
        observeIce();
        return;
      case "checked":
        await until(() => peer._native.selectedCandidatePair() != null);
        return;
      case "ice": {
        const ice = peer.sctp?.transport.iceTransport;
        const pair = ice?.getSelectedCandidatePair();
        const remote = pair?.remote;
        const selected = peer._native?.selectedCandidatePair();
        const signaled = ice
          ?.getRemoteCandidates()
          .some((c) => c.address === selected?.remote.address);
        return {
          state: peer.iceConnectionState,
          changes,
          selections,
          native: Boolean(selected),
          matchesSelection:
            selected &&
            pair &&
            pair.local.port === selected.local.port &&
            pair.local.address === selected.local.address &&
            remote.port === selected.remote.port &&
            (selected.remote.peerReflexive
              ? remote.type === "prflx" &&
                remote.candidate === "" &&
                remote.address === (signaled ? selected.remote.address : null)
              : remote.type === "host" && remote.address === selected.remote.address),
          localType: pair?.local.type,
          remoteType: remote?.type,
          redacted:
            remote?.address === null &&
            remote?.candidate === "" &&
            remote?.toJSON().candidate === "",
          remotePort: remote?.port,
          remoteRelatedPort: remote?.relatedPort,
          remoteRelatedAddressHidden: remote?.relatedAddress === null,
          publicKind: remote?.type,
          nativeKind: selected?.remote.peerReflexive ? "prflx" : "host",
          signaled,
          localMatches:
            pair?.local.address === selected?.local.address &&
            pair?.local.port === selected?.local.port,
          remoteMatches: remote?.address === selected?.remote.address,
          remotePortMatches: remote?.port === selected?.remote.port,
          remoteList: ice?.getRemoteCandidates().map((candidate) => candidate.type),
        };
      }
      case "restart":
        return peer.restartIce();
      case "propose":
        await peer.createOffer({ iceRestart: true });
        return;
      case "nativeClose":
        channel._native.close();
        return;
      case "closed":
        await until(() => channel.readyState === "closed");
        return snapshot();
      case "cancel":
        channel.close();
        await until(() => channel.readyState === "closed");
        return;
      case "control":
        control = peer.createDataChannel("control", { negotiated: true, id: 6 });
        control.onmessage = ({ data }) => {
          confirmed = data === "connected";
        };
        return;
      case "confirm":
        await until(() => control.readyState === "open");
        control.send("connected");
        await until(() => confirmed);
        return snapshot();
      case "send":
        channel.send(data);
        channel.send(Uint8Array.of(0, 128, 255));
        return;
      case "closeOnFirst":
        channel.onmessage = ({ data }) => {
          messages.push([data, channel.readyState]);
          if (messages.length === 1) {
            channel.send(new Blob(["ack"]));
            channel.close();
          }
        };
        return;
      case "burst":
        for (let i = 0; i < 32; i++) channel.send(String(i));
        return;
      case "received":
        await until(() => messages.length >= 2);
        return snapshot();
      case "snapshot":
        return snapshot();
      case "stop":
        peer?.close();
        return;
      default:
        throw new Error(`Invalid transport command ${command}`);
    }
  };
}

if (process.argv[2] === "answerer" && process.send) {
  const handle = endpoint();
  process.on("message", async ({ command, data }) => {
    try {
      process.send({ value: await handle(command, data) });
    } catch (error) {
      process.send({ error: error.message });
    }
    if (command === "stop") process.disconnect();
  });
}

function answerer(t, separate) {
  if (!separate) {
    const handle = endpoint();
    t.after(() => handle("stop"));
    return handle;
  }
  const child = fork(__filename, ["answerer"], { execArgv: [] });
  // One command at a time. IPC carries signaling, commands and observations only.
  const request = async (command, data) => {
    if (!child.connected) throw new Error("Answerer disconnected");
    const reply = once(child, "message", { signal: AbortSignal.timeout(20000) });
    child.send({ command, data });
    const [result] = await reply;
    if (result.error) throw new Error(result.error);
    return result.value;
  };
  t.after(async () => {
    try {
      const [[code]] = await Promise.all([
        once(child, "exit", { signal: AbortSignal.timeout(5000) }),
        request("stop"),
      ]);
      if (code !== 0) throw new Error(`Answerer exited with code ${code}`);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
  return request;
}

module.exports = { answerer, endpoint };
