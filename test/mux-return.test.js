"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const dgram = require("node:dgram");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { RTCPeerConnection, nonstandard } = require("..");
const { gathered } = require("./fixtures/peers");

async function unusedUdpPort() {
  const socket = dgram.createSocket("udp4");
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  return port;
}

test("a peer killed without closing can come back on its port", { timeout: 20000 }, async (t) => {
  const port = await unusedUdpPort();
  const listener = new nonstandard.IceUdpMuxListener(0, "127.0.0.1");
  t.after(() => listener.close());

  async function connect() {
    const peerConnection = new RTCPeerConnection();
    nonstandard.configurePeerConnection(peerConnection, {
      enableIceUdpMux: true,
      iceUdpMuxPort: listener.port(),
    });
    peerConnection.ondatachannel = ({ channel }) => {
      channel.onmessage = ({ data }) => channel.send(data);
    };
    const child = fork(path.join(__dirname, "fixtures", "fixed-port-peer.js"), [String(port)]);
    t.after(() => {
      child.kill("SIGKILL");
      peerConnection.close();
    });
    const [offer] = await once(child, "message");
    await peerConnection.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await peerConnection.setLocalDescription();
    await gathered(peerConnection);
    child.send({ sdp: peerConnection.localDescription.sdp });
    const [reply] = await once(child, "message");
    assert.deepEqual(reply, { echo: "hello" });
    return child;
  }

  const child = await connect();
  child.kill("SIGKILL");
  await once(child, "exit");
  // The server still waits for the first peer, which takes about 30 seconds.
  await connect();
});
