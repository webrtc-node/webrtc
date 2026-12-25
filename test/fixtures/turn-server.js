"use strict";

// A TURN server for tests: UDP over IPv4 with long-term credentials (RFC 8656),
// limited to the requests an ICE agent makes.
const { createHmac, randomBytes } = require("node:crypto");
const dgram = require("node:dgram");
const { once } = require("node:events");

const MAGIC_COOKIE = 0x2112a442;
const METHOD = { allocate: 3, refresh: 4, send: 6, data: 7, createPermission: 8, channelBind: 9 };
const ATTRIBUTE = {
  username: 0x06,
  messageIntegrity: 0x08,
  errorCode: 0x09,
  channelNumber: 0x0c,
  lifetime: 0x0d,
  xorPeerAddress: 0x12,
  data: 0x13,
  realm: 0x14,
  nonce: 0x15,
  xorRelayedAddress: 0x16,
  xorMappedAddress: 0x20,
};
const CLASS = { request: 0, indication: 0x10, success: 0x100, error: 0x110 };
const REALM = "test.invalid";
const account = { username: "user", credential: "secret" };
// The long-term key of this account: MD5 of "user:test.invalid:secret".
const KEY = Buffer.from("4a57b33e0e0509e39a353cf576103e8c", "hex");

function parse(packet) {
  if (packet.length < 20 || packet.readUInt32BE(4) !== MAGIC_COOKIE) return null;
  const type = packet.readUInt16BE(0);
  const attributes = new Map();
  for (let offset = 20; offset + 4 <= packet.length; ) {
    const id = packet.readUInt16BE(offset);
    const length = packet.readUInt16BE(offset + 2);
    if (!attributes.has(id)) {
      attributes.set(id, { value: packet.subarray(offset + 4, offset + 4 + length), offset });
    }
    offset += 4 + ((length + 3) & ~3);
  }
  return {
    method: type & 0x0f,
    class: type & 0x110,
    transaction: packet.subarray(8, 20),
    get: (id) => attributes.get(id)?.value,
    offsetOf: (id) => attributes.get(id)?.offset,
  };
}

function attribute(id, value) {
  const encoded = Buffer.alloc(4 + ((value.length + 3) & ~3));
  encoded.writeUInt16BE(id, 0);
  encoded.writeUInt16BE(value.length, 2);
  value.copy(encoded, 4);
  return encoded;
}

function integrity(message, length, key) {
  const covered = Buffer.from(message.subarray(0, length));
  covered.writeUInt16BE(length - 20 + 24, 2);
  return createHmac("sha1", key).update(covered).digest();
}

function build(method, messageClass, transaction, attributes, key) {
  const header = Buffer.alloc(20);
  header.writeUInt16BE(method | messageClass, 0);
  header.writeUInt32BE(MAGIC_COOKIE, 4);
  transaction.copy(header, 8);
  let message = Buffer.concat([header, ...attributes]);
  if (key) {
    const value = integrity(message, message.length, key);
    message = Buffer.concat([message, attribute(ATTRIBUTE.messageIntegrity, value)]);
  }
  message.writeUInt16BE(message.length - 20, 2);
  return message;
}

function encodeAddress({ address, port }) {
  const value = Buffer.alloc(8);
  value[1] = 1; // IPv4
  value.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 2);
  const bytes = Buffer.from(address.split(".").map(Number));
  value.writeUInt32BE((bytes.readUInt32BE(0) ^ MAGIC_COOKIE) >>> 0, 4);
  return value;
}

function decodeAddress(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE((value.readUInt32BE(4) ^ MAGIC_COOKIE) >>> 0, 0);
  return { address: bytes.join("."), port: value.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16) };
}

function uint32(value) {
  const encoded = Buffer.alloc(4);
  encoded.writeUInt32BE(value);
  return encoded;
}

function errorCode(code) {
  return attribute(ATTRIBUTE.errorCode, Buffer.from([0, 0, Math.floor(code / 100), code % 100]));
}

async function createTurnServer(t) {
  const nonce = Buffer.from(randomBytes(8).toString("hex"));
  const allocations = new Map();
  const stats = { allocations: 0, rejected: 0, relayed: 0 };
  const server = dgram.createSocket("udp4");
  let closed = false;

  function authenticated(message, packet) {
    const value = message.get(ATTRIBUTE.messageIntegrity);
    return (
      message.get(ATTRIBUTE.username)?.toString() === account.username &&
      value?.equals(integrity(packet, message.offsetOf(ATTRIBUTE.messageIntegrity), KEY))
    );
  }

  async function allocate(client) {
    const relay = dgram.createSocket("udp4");
    const allocation = { client, relay, permissions: new Set(), channels: new Map() };
    allocations.set(`${client.address}:${client.port}`, allocation);
    stats.allocations += 1;
    relay.on("message", (data, peer) => {
      if (!allocation.permissions.has(peer.address)) return;
      stats.relayed += 1;
      const channel = allocation.channels.get(`${peer.address}:${peer.port}`);
      if (channel) {
        const header = Buffer.alloc(4);
        header.writeUInt16BE(channel, 0);
        header.writeUInt16BE(data.length, 2);
        server.send(Buffer.concat([header, data]), client.port, client.address);
        return;
      }
      const attributes = [
        attribute(ATTRIBUTE.xorPeerAddress, encodeAddress(peer)),
        attribute(ATTRIBUTE.data, data),
      ];
      const indication = build(METHOD.data, CLASS.indication, randomBytes(12), attributes);
      server.send(indication, client.port, client.address);
    });
    relay.bind(0, "127.0.0.1");
    await once(relay, "listening");
    return allocation;
  }

  async function handle(packet, client) {
    const id = `${client.address}:${client.port}`;
    const channel = packet.length >= 4 ? packet.readUInt16BE(0) : 0;
    if (channel >= 0x4000 && channel < 0x8000) {
      const allocation = allocations.get(id);
      for (const [peer, number] of allocation?.channels ?? []) {
        if (number !== channel) continue;
        const [address, port] = peer.split(":");
        const data = packet.subarray(4, 4 + packet.readUInt16BE(2));
        allocation.relay.send(data, Number(port), address);
      }
      return;
    }
    const message = parse(packet);
    if (!message) return;
    if (message.class === CLASS.indication) {
      if (message.method !== METHOD.send) return;
      const peer = decodeAddress(message.get(ATTRIBUTE.xorPeerAddress));
      const allocation = allocations.get(id);
      if (allocation?.permissions.has(peer.address)) {
        allocation.relay.send(message.get(ATTRIBUTE.data), peer.port, peer.address);
      }
      return;
    }
    if (message.class !== CLASS.request) return;
    const reply = (messageClass, attributes, replyKey) => {
      if (closed) return;
      const response = build(
        message.method,
        messageClass,
        message.transaction,
        attributes,
        replyKey,
      );
      server.send(response, client.port, client.address);
    };
    if (!authenticated(message, packet)) {
      if (message.get(ATTRIBUTE.messageIntegrity)) stats.rejected += 1;
      reply(CLASS.error, [
        errorCode(401),
        attribute(ATTRIBUTE.realm, Buffer.from(REALM)),
        attribute(ATTRIBUTE.nonce, nonce),
      ]);
      return;
    }
    const lifetime = attribute(ATTRIBUTE.lifetime, uint32(600));
    if (message.method === METHOD.allocate) {
      const allocation = allocations.get(id) ?? (await allocate(client));
      reply(
        CLASS.success,
        [
          attribute(ATTRIBUTE.xorRelayedAddress, encodeAddress(allocation.relay.address())),
          attribute(ATTRIBUTE.xorMappedAddress, encodeAddress(client)),
          lifetime,
        ],
        KEY,
      );
      return;
    }
    const allocation = allocations.get(id);
    if (!allocation) {
      reply(CLASS.error, [errorCode(437)], KEY);
      return;
    }
    if (message.method === METHOD.refresh) {
      reply(CLASS.success, [lifetime], KEY);
      return;
    }
    const peer = decodeAddress(message.get(ATTRIBUTE.xorPeerAddress));
    allocation.permissions.add(peer.address);
    if (message.method === METHOD.channelBind) {
      const number = message.get(ATTRIBUTE.channelNumber).readUInt16BE(0);
      allocation.channels.set(`${peer.address}:${peer.port}`, number);
    }
    reply(CLASS.success, [], KEY);
  }

  server.on("message", handle);
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    closed = true;
    server.close();
    for (const { relay } of allocations.values()) relay.close();
  });
  return { stats, url: `turn:127.0.0.1:${server.address().port}?transport=udp` };
}

module.exports = { account, createTurnServer };
