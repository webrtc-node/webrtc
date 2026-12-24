"use strict";

const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const test = require("node:test");
const zlib = require("node:zlib");
const { nonstandard } = require("..");

function crc32(buffer) {
  // zlib.crc32() needs Node.js 20.15. A gzip trailer has the same checksum.
  const trailer = zlib.gzipSync(buffer).subarray(-8);
  return trailer.readUInt32LE(0);
}

function bindingRequest(index) {
  const username = Buffer.from(`local${String(index).padStart(6, "0")}:remote`.padEnd(20, "x"));
  const message = Buffer.alloc(20 + 4 + username.length + 24);
  message.writeUInt16BE(1, 0); // Binding request
  message.writeUInt32BE(0x2112a442, 4);
  message.writeUInt32BE(index, 16);
  message.writeUInt16BE(6, 20); // USERNAME
  message.writeUInt16BE(username.length, 22);
  username.copy(message, 24);
  const integrity = 24 + username.length;
  message.writeUInt16BE(8, integrity); // MESSAGE-INTEGRITY
  message.writeUInt16BE(20, integrity + 2);
  message.writeUInt16BE(message.length - 20 + 8, 2); // Includes the fingerprint
  const fingerprint = Buffer.alloc(8);
  fingerprint.writeUInt16BE(0x8028, 0);
  fingerprint.writeUInt16BE(4, 2);
  fingerprint.writeUInt32BE((crc32(message) ^ 0x5354554e) >>> 0, 4);
  return Buffer.concat([message, fingerprint]);
}

test("the ICE UDP mux listener limits the requests waiting for the event loop", async (t) => {
  const reserved = dgram.createSocket("udp4").bind(0, "127.0.0.1");
  await once(reserved, "listening");
  const { port } = reserved.address();
  reserved.close();
  await once(reserved, "close");

  const listener = new nonstandard.IceUdpMuxListener(port, "127.0.0.1");
  t.after(() => listener.close());
  let received = 0;
  listener.onUnhandledStunRequest(() => {
    received += 1;
  });
  const socket = dgram.createSocket("udp4").bind(0, "127.0.0.1");
  t.after(() => socket.close());
  await once(socket, "listening");
  // A connected socket sends at once. Otherwise the address lookup defers the send.
  socket.connect(port, "127.0.0.1");
  await once(socket, "connect");

  // Datagrams leave during this loop, but callbacks cannot run until it ends.
  for (let index = 0; index < 1000; index += 1) {
    socket.send(bindingRequest(index));
    if (index % 50 === 49) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  // Let the listener read the rest of its socket buffer before the queue drains.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(received > 0, "no request arrived");
  assert.ok(received <= 256, `${received} requests were waiting`);

  const before = received;
  socket.send(bindingRequest(1000));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(received, before + 1, "the listener stopped after reaching its limit");
});
