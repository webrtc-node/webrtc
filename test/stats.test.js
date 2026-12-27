"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RTCPeerConnection, RTCStatsReport } = require("..");
const { connectedPeers, exchange, negotiated, opened } = require("./fixtures/peers");
const { connectRemotePeer, waitFor } = require("./fixtures/remote-datachannel");

const byType = (report, type) => [...report.values()].filter((stats) => stats.type === type);

test("getStats() describes a connected data channel and its path", async (t) => {
  const { peerConnection, channel, request, close } = await connectRemotePeer({ echo: true });
  t.after(close);
  channel.binaryType = "arraybuffer";
  channel.send("h\u00e9llo");
  await waitFor(channel, "message");
  channel.send(new Uint8Array(10));
  await waitFor(channel, "message");

  const report = await peerConnection.getStats();
  assert.ok(report instanceof RTCStatsReport);
  for (const [id, stats] of report) {
    assert.equal(stats.id, id);
    assert.ok(Math.abs(stats.timestamp - Date.now()) < 5000);
    assert.ok(!Object.values(stats).includes(null));
  }

  const [transport] = byType(report, "transport");
  assert.equal(transport.dtlsState, "connected");
  const pair = report.get(transport.selectedCandidatePairId);
  assert.equal(pair.type, "candidate-pair");
  assert.equal(pair.state, "succeeded");
  const selected = peerConnection.sctp.transport.iceTransport.getSelectedCandidatePair();
  for (const side of ["local", "remote"]) {
    const candidate = report.get(pair[`${side}CandidateId`]);
    assert.equal(candidate.type, `${side}-candidate`);
    assert.equal(candidate.address, selected[side].address ?? undefined);
    assert.equal(candidate.port, selected[side].port);
  }
  for (const [side, description] of [
    ["local", peerConnection.localDescription],
    ["remote", peerConnection.remoteDescription],
  ]) {
    const certificate = report.get(transport[`${side}CertificateId`]);
    const signaled = description.sdp.match(/^a=fingerprint:\S+ (\S+)/m)[1];
    assert.equal(certificate.fingerprint, signaled.toUpperCase());
  }
  // The other peer runs in another process, so its certificate comes from DTLS.
  const { transport: dtls } = peerConnection.sctp;
  const [remoteCertificate, ...rest] = dtls.getRemoteCertificates();
  assert.ok(remoteCertificate instanceof ArrayBuffer);
  assert.equal(rest.length, 0);
  assert.equal(
    Buffer.from(remoteCertificate).toString("base64"),
    report.get(transport.remoteCertificateId).base64Certificate,
  );
  new Uint8Array(remoteCertificate).fill(0);
  assert.equal(new Uint8Array(dtls.getRemoteCertificates()[0])[0], 0x30);

  assert.equal(transport.dtlsRole, "server");
  assert.equal(transport.tlsVersion, "FEFD");
  assert.match(transport.dtlsCipher, /^TLS_\w+$/);
  assert.equal(transport.iceRole, "controlling");
  assert.equal(transport.selectedCandidatePairChanges, 1);
  for (const name of ["packetsSent", "packetsReceived"]) assert.ok(transport[name] > 4);
  for (const name of ["bytesSent", "bytesReceived"]) assert.ok(transport[name] > 1000);

  assert.deepEqual(
    byType(report, "data-channel").map((stats) => ({
      label: stats.label,
      dataChannelIdentifier: stats.dataChannelIdentifier,
      state: stats.state,
      messagesSent: stats.messagesSent,
      bytesSent: stats.bytesSent,
      messagesReceived: stats.messagesReceived,
      bytesReceived: stats.bytesReceived,
    })),
    [
      {
        label: channel.label,
        dataChannelIdentifier: channel.id,
        state: "open",
        messagesSent: 2,
        bytesSent: 16,
        messagesReceived: 2,
        bytesReceived: 16,
      },
    ],
  );

  channel.close();
  await request("closed", { label: channel.label });
  if (channel.readyState !== "closed") await waitFor(channel, "close");
  const [peer] = byType(await peerConnection.getStats(), "peer-connection");
  assert.equal(peer.dataChannelsOpened, 1);
  assert.equal(peer.dataChannelsClosed, 1);
});

test("getStats() leaves out messages that were not sent", async (t) => {
  const peers = connectedPeers(t);
  const channels = negotiated(peers);
  await exchange(...peers);
  await opened(channels);
  const [channel] = channels;
  const failed = new Blob(["123456789"]);
  failed.arrayBuffer = async () => {
    throw new Error("read failed");
  };
  const error = once(channel, "error");
  channel.send(failed);
  channel.send("a");
  await error;
  await channel._sendTail;
  const stats = [...(await peers[0].getStats()).values()].find(
    ({ type }) => type === "data-channel",
  );
  assert.deepEqual([stats.messagesSent, stats.bytesSent], [1, 1]);
});

test("getStats() works before connecting and after close()", async () => {
  const peer = new RTCPeerConnection();
  assert.deepEqual(
    [...(await peer.getStats()).values()].map((stats) => stats.type),
    ["peer-connection"],
  );
  peer.createDataChannel("unopened");
  peer.close();
  const report = await peer.getStats(null);
  const [stats] = byType(report, "peer-connection");
  assert.equal(stats.dataChannelsOpened, 0);
  assert.equal(stats.dataChannelsClosed, 0);
});

test("getStats() describes the transport before the answer and after close()", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  peer.createDataChannel("transport");
  await peer.setLocalDescription();
  const transportStats = async () => byType(await peer.getStats(), "transport")[0];
  const before = await transportStats();
  assert.equal(before.iceRole, "controlling");
  assert.equal(before.dtlsRole, "unknown");
  assert.equal(before.selectedCandidatePairChanges, 0);
  for (const name of ["tlsVersion", "dtlsCipher", "remoteCertificateId", "packetsSent"])
    assert.ok(!(name in before), name);
  await peer.setLocalDescription({ type: "rollback" });
  peer.createDataChannel("again");
  await peer.setLocalDescription();
  peer.close();
  assert.equal((await transportStats()).dtlsState, "closed");
});

test("getStats() tells the negotiated DTLS role before the connection", async (t) => {
  const offerer = new RTCPeerConnection();
  t.after(() => offerer.close());
  offerer.createDataChannel("role");
  await offerer.setLocalDescription();
  const { sdp } = offerer.localDescription;
  for (const [setup, answererRole, offererRole] of [
    ["actpass", "client", "server"],
    ["active", "server", "client"],
    ["passive", "client", "server"],
  ]) {
    const answerer = new RTCPeerConnection();
    t.after(() => answerer.close());
    const offer = { type: "offer", sdp: sdp.replace("a=setup:actpass", `a=setup:${setup}`) };
    await answerer.setRemoteDescription(offer);
    const role = async (peer) => byType(await peer.getStats(), "transport")[0].dtlsRole;
    assert.equal(await role(answerer), "unknown");
    await answerer.setLocalDescription();
    assert.equal(await role(answerer), answererRole, setup);
    if (setup !== "actpass") continue;
    // The answer has no candidates yet, so the peers can't connect.
    const answer = {
      type: "answer",
      sdp: answerer.localDescription.sdp.replace(/a=candidate.*\r\n/g, ""),
    };
    await offerer.setRemoteDescription(answer);
    assert.equal(await role(offerer), offererRole);
  }
});

test("the ICE role does not change when the answerer offers next", async (t) => {
  const [first, second] = [new RTCPeerConnection(), new RTCPeerConnection()];
  t.after(() => {
    first.close();
    second.close();
  });
  first.createDataChannel("role");
  await first.setLocalDescription();
  await second.setRemoteDescription(first.localDescription);
  await second.setLocalDescription();
  await first.setRemoteDescription(second.localDescription);
  await second.setLocalDescription();
  await first.setRemoteDescription(second.localDescription);
  await first.setLocalDescription();
  await second.setRemoteDescription(first.localDescription);
  assert.equal(first.sctp.transport.iceTransport.role, "controlling");
  assert.equal(second.sctp.transport.iceTransport.role, "controlled");
});

test("getStats() rejects a selector and declares no required argument", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  // Libraries tell this signature from the removed callback form by its length.
  assert.equal(peer.getStats.length, 0);
  await assert.rejects(peer.getStats({}), TypeError);
  await assert.rejects(
    peer.getStats(() => {}),
    TypeError,
  );
});

test("RTCStatsReport is a read-only maplike", async (t) => {
  const peer = new RTCPeerConnection();
  t.after(() => peer.close());
  const report = await peer.getStats();
  assert.throws(() => new RTCStatsReport(), TypeError);
  assert.equal(report.set, undefined);
  assert.equal(report.size, 1);
  const [id] = report.keys();
  assert.ok(report.has(id));
  assert.ok(!report.has("missing"));
  assert.deepEqual([...report], [...report.entries()]);
  const context = {};
  const calls = [];
  report.forEach(function (stats, key, map) {
    calls.push([this, stats, key, map]);
  }, context);
  assert.deepEqual(calls, [[context, report.get(id), id, report]]);
});
