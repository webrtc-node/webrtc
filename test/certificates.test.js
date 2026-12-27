"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { X509Certificate } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const { RTCPeerConnection, nonstandard } = require("..");
const { certificateMaterial } = require("../dist/certificate");

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
};

async function describe(peer) {
  await peer.setLocalDescription();
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
  return peer.localDescription.toJSON();
}

function createPair(t, ...configurations) {
  const peers = [0, 1].map((index) => new RTCPeerConnection(configurations[index]));
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  return peers;
}

async function negotiate(caller, callee, changeAnswer = (answer) => answer) {
  await callee.setRemoteDescription(await describe(caller));
  await caller.setRemoteDescription(changeAnswer(await describe(callee)));
}

// Replaces the first byte of the fingerprint with a different one.
function changeFingerprint({ type, sdp }) {
  const changed = sdp.replace(/(a=fingerprint:sha-256 )(..)/gi, (_, prefix, byte) => {
    return prefix + (byte === "00" ? "01" : "00");
  });
  assert.notEqual(changed, sdp);
  return { type, sdp: changed };
}

test("peers connect with RSA and ECDSA certificates", { timeout: 30000 }, async (t) => {
  const rsa = await RTCPeerConnection.generateCertificate(RSA);
  const ecdsa = await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" });
  const [caller, callee] = createPair(t, { certificates: [rsa] }, { certificates: [ecdsa] });
  const channel = caller.createDataChannel("certificates");
  const opened = once(channel, "open");
  await negotiate(caller, callee);
  await opened;
  for (const [peer, certificate] of [
    [caller, rsa],
    [callee, ecdsa],
  ]) {
    const [{ algorithm, value }] = certificate.getFingerprints();
    const line = `a=fingerprint:${algorithm} ${value}`.toLowerCase();
    assert.ok(peer.localDescription.sdp.toLowerCase().includes(line));
  }
  const remote = nonstandard.getRemoteFingerprint(callee);
  assert.equal(remote.value.toLowerCase(), rsa.getFingerprints()[0].value.toLowerCase());
});

test("certificate generation rejects weak and unsupported algorithms", async () => {
  const unsupported = [
    null,
    { name: "ECDSA", namedCurve: "P-384" },
    { ...RSA, hash: "SHA-1" },
    { ...RSA, hash: { name: "SHA-1" } },
    { ...RSA, modulusLength: 512 },
    { ...RSA, modulusLength: 2048.5 },
    { ...RSA, publicExponent: new Uint8Array([3]) },
    { ...RSA, publicExponent: 65537 },
    { name: "HMAC" },
  ];
  for (const algorithm of unsupported) {
    await assert.rejects(RTCPeerConnection.generateCertificate(algorithm), {
      name: "NotSupportedError",
    });
  }
});

test("an expired certificate cannot be used", async () => {
  const certificate = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
    expires: 0,
  });
  assert.ok(certificate.expires <= Date.now());
  assert.throws(() => new RTCPeerConnection({ certificates: [certificate] }), {
    name: "InvalidAccessError",
  });
});

test("the expiry of a certificate cannot be changed", async () => {
  const certificate = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
    expires: 0,
  });
  const { expires } = certificate;
  assert.throws(() => {
    certificate.expires = Date.now() + 60_000;
  }, TypeError);
  assert.equal(certificate.expires, expires);
  assert.throws(() => new RTCPeerConnection({ certificates: [certificate] }), {
    name: "InvalidAccessError",
  });
});

test("the expiry is checked without the public property", async () => {
  const generated = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
  });
  const { certificatePem, keyPem } = certificateMaterial.get(generated);
  const expired = [
    await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256", expires: 0 }),
    nonstandard.importCertificate({ certificatePem, privateKeyPem: keyPem, expires: Date.now() }),
  ];
  for (const certificate of expired) {
    for (const change of [
      () => Object.defineProperty(certificate, "expires", { value: Date.now() + 60_000 }),
      () => delete certificate.expires,
    ]) {
      change();
      assert.throws(() => new RTCPeerConnection({ certificates: [certificate] }), {
        name: "InvalidAccessError",
      });
    }
  }
  delete generated.expires;
  new RTCPeerConnection({ certificates: [generated] }).close();
});

test("the reported expiry matches the certificate", async () => {
  for (const expires of [0, 1, 60_000, Number.MAX_SAFE_INTEGER]) {
    const certificate = await RTCPeerConnection.generateCertificate({
      name: "ECDSA",
      namedCurve: "P-256",
      expires,
    });
    const { validTo } = new X509Certificate(certificateMaterial.get(certificate).certificatePem);
    assert.equal(certificate.expires, Date.parse(validTo));
  }
});

test("a certificate that waited for a worker keeps its lifetime", () => {
  const script = `
    const { RTCPeerConnection } = require(${JSON.stringify(path.resolve(__dirname, ".."))});
    const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]) };
    const queue = Array.from({ length: 40 }, () => RTCPeerConnection.generateCertificate(rsa));
    let queueDone;
    Promise.all(queue).then(() => { queueDone = Date.now(); });
    RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256", expires: 1000 })
      .then(({ expires }) => console.log(expires - queueDone));
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: { ...process.env, UV_THREADPOOL_SIZE: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  // Certificates store whole seconds, and the queue is reported with some delay.
  const lifetime = Number(result.stdout);
  assert.ok(lifetime > 0 && lifetime < 2500, `${lifetime} ms`);
});

test("generating an RSA certificate does not block JavaScript", async () => {
  let settled = false;
  const generated = RTCPeerConnection.generateCertificate({ ...RSA, modulusLength: 4096 });
  generated.then(() => {
    settled = true;
  });
  // The key takes far longer than one turn of the event loop.
  await new Promise(setImmediate);
  assert.equal(settled, false);
  await generated;
});

// Far more keys than can be generated before the timeout.
const exits = {
  "a process that exits": "generate(); setImmediate(() => process.exit(0));",
  "a worker that is terminated": `
    const { Worker } = require("node:worker_threads");
    const worker = new Worker(
      'const { RTCPeerConnection } = require(".");' +
      'const generate = ' + generate + '; generate();' +
      'require("node:worker_threads").parentPort.postMessage("started");',
      { eval: true },
    );
    worker.once("message", () => worker.terminate().then(() => console.log("terminated")));`,
};
for (const [name, script] of Object.entries(exits)) {
  test(`${name} does not wait for certificates or crash`, () => {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `const { RTCPeerConnection } = require(".");
        const generate = () => {
          for (let i = 0; i < 200; i++) {
            RTCPeerConnection.generateCertificate({
              name: "RSASSA-PKCS1-v1_5",
              hash: "SHA-256",
              modulusLength: 4096,
              publicExponent: new Uint8Array([1, 0, 1]),
            }).catch(() => {});
          }
        };
        ${script}`,
      ],
      { cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `${result.signal} ${result.stderr}`);
  });
}

test("a peer whose certificate does not match its fingerprint cannot connect", {
  timeout: 30000,
}, async (t) => {
  const [caller, callee] = createPair(t);
  const channel = caller.createDataChannel("mismatch");
  channel.onopen = () => assert.fail("The channel opened");
  callee.ondatachannel = () => assert.fail("The remote peer received a channel");
  const failed = new Promise((resolve) => {
    caller.onconnectionstatechange = () => {
      assert.notEqual(caller.connectionState, "connected");
      if (caller.connectionState === "failed") resolve();
    };
  });
  await negotiate(caller, callee, changeFingerprint);
  await failed;
  assert.notEqual(channel.readyState, "open");
});

test("fingerprint verification can be turned off for one peer", { timeout: 30000 }, async (t) => {
  const [caller, callee] = createPair(t);
  nonstandard.configurePeerConnection(caller, { disableFingerprintVerification: true });
  const channel = caller.createDataChannel("unverified");
  const opened = once(channel, "open");
  await negotiate(caller, callee, changeFingerprint);
  await opened;
});
