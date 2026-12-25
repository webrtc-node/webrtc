"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RTCPeerConnection, RTCStatsReport } = require("..");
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
  const certificate = report.get(transport.localCertificateId);
  const signaled = peerConnection.localDescription.sdp.match(/^a=fingerprint:\S+ (\S+)/m)[1];
  assert.equal(certificate.fingerprint.toLowerCase(), signaled.toLowerCase());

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
