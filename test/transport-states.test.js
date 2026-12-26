"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { RTCPeerConnection } = require("../");

async function connect(t) {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  t.after(() => {
    a.close();
    b.close();
  });
  a.onicecandidate = ({ candidate }) => b.addIceCandidate(candidate);
  b.onicecandidate = ({ candidate }) => a.addIceCandidate(candidate);
  const channel = a.createDataChannel("data", { negotiated: true, id: 0 });
  b.createDataChannel("data", { negotiated: true, id: 0 });
  await a.setLocalDescription();
  const states = [];
  const { sctp } = a;
  for (const [name, target] of [
    ["sctp", sctp],
    ["dtls", sctp.transport],
  ]) {
    target.onstatechange = () => states.push(`${name} ${target.state}`);
  }
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription();
  await a.setRemoteDescription(b.localDescription);
  if (channel.readyState !== "open") await once(channel, "open");
  return { a, b, channel, states };
}

test("the DTLS and SCTP transports report each state once", { timeout: 30_000 }, async (t) => {
  const { a, b, channel, states } = await connect(t);
  assert.deepEqual(states.splice(0), ["dtls connecting", "dtls connected", "sctp connected"]);
  const closed = once(a.sctp.transport, "statechange");
  b.close();
  await closed;
  if (channel.readyState !== "closed") await once(channel, "close");
  assert.deepEqual(states.splice(0), ["sctp closed", "dtls closed"]);
  a.close();
  assert.deepEqual(states, []);
});

test("a peer can close itself from a DTLS state change", { timeout: 30_000 }, async (t) => {
  const { a, b, states } = await connect(t);
  states.length = 0;
  const { sctp } = a;
  const closed = new Promise((resolve) => {
    sctp.onstatechange = () => {
      states.push(`sctp ${sctp.state}`);
      a.close();
      setImmediate(resolve);
    };
  });
  b.close();
  await closed;
  assert.deepEqual(states, ["sctp closed"]);
  assert.equal(sctp.transport.state, "closed");
});
