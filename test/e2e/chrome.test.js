"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { after, before, test } = require("node:test");
const vm = require("node:vm");
const {
  DEFAULT_TIMEOUT,
  RTCPeerConnection,
  binarySignature,
  bytesOf,
  closePair,
  collectStrings,
  connectChromeOfferer,
  connectChromeOffererTrickle,
  connectNodeOfferer,
  withContext,
  connectNodeOffererTrickle,
  createChromeE2EContext,
  gatherLocalDescription,
  gatherRestartedDescription,
  iceUfrag,
  stripIceCandidates,
  waitFor,
  waitForMessage,
  waitForOpen,
} = require("./chrome-harness");

let context;

before(async () => {
  context = await createChromeE2EContext();
  console.log(`Chrome ${context.browser.version()}`);
});

after(async () => {
  await context?.close();
});

async function withPage(callback) {
  const page = await context.newPage();
  try {
    return await callback(page);
  } finally {
    await page.close();
  }
}

async function closeChannelGracefully(page, channel) {
  if (channel.readyState !== "closed") {
    const closePromise = waitFor(channel, "close");
    channel.close();
    await closePromise;
  }
  await page.waitForFunction(() => window.chromeE2E.snapshot().primaryState === "closed", null, {
    timeout: DEFAULT_TIMEOUT,
  });
}

test("ICE policy updates and receive-side close match Chrome", async () => {
  await withPage(async (page) => {
    const pc = new RTCPeerConnection();
    try {
      pc.createDataChannel("policy");
      await pc.createOffer();
      pc.setConfiguration({ iceTransportPolicy: "relay", iceServers: [] });
      const gathered = [];
      pc.onicecandidate = ({ candidate }) => {
        if (candidate?.candidate) gathered.push(candidate.type);
      };
      const description = await gatherLocalDescription(pc);
      assert.deepEqual(gathered, []);
      assert.doesNotMatch(description.sdp, /^a=candidate:/m);
      const browser = await page.evaluate(async () => {
        const peer = new RTCPeerConnection();
        try {
          peer.createDataChannel("policy");
          await peer.createOffer();
          peer.setConfiguration({ iceTransportPolicy: "relay", iceServers: [] });
          const done = new Promise(
            (resolve) =>
              (peer.onicecandidate = ({ candidate }) => {
                if (candidate === null) resolve();
              }),
          );
          await peer.setLocalDescription();
          await done;
          return /^a=candidate:/m.test(peer.localDescription.sdp);
        } finally {
          peer.close();
        }
      });
      assert.equal(browser, false);
    } finally {
      pc.close();
    }
    for (const connect of [connectNodeOfferer, connectChromeOffererTrickle]) {
      const { peerConnection, channel } = await connect(page);
      try {
        const ice = peerConnection.sctp.transport.iceTransport;
        assert.ok(ice.getSelectedCandidatePair());
        const messages = [];
        const closed = waitFor(channel, "close");
        channel.onmessage = ({ data }) => {
          messages.push([data, channel.readyState]);
          channel.close();
        };
        await page.evaluate(() => {
          for (let i = 0; i < 32; i++) window.chromeE2E.sendString(String(i));
        });
        await closed;
        assert.deepEqual(messages, [["0", "open"]]);
      } finally {
        await closePair(page, peerConnection);
      }
    }
  });
});

test("Node offerer interoperates with Chrome for text, binary, and close", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page);
    channel.binaryType = "arraybuffer";
    try {
      channel.send("node-to-chrome");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("node-to-chrome"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );

      const nodeBytes = [0, 1, 2, 127, 128, 253, 254, 255];
      channel.send(Uint8Array.from(nodeBytes));
      await page.waitForFunction(
        (length) => window.chromeE2E.snapshot().binaries.some((value) => value.length === length),
        nodeBytes.length,
        { timeout: DEFAULT_TIMEOUT },
      );

      const textPromise = waitForMessage(channel, (data) => data === "chrome-to-node");
      await page.evaluate(() => window.chromeE2E.sendString("chrome-to-node"));
      assert.equal(await textPromise, "chrome-to-node");

      const chromeBytes = [9, 8, 7, 6, 5, 4, 3, 2, 1];
      const binaryPromise = waitForMessage(
        channel,
        (data) => typeof data !== "string" && data.byteLength === chromeBytes.length,
      );
      await page.evaluate((value) => window.chromeE2E.sendBinary(value), chromeBytes);
      assert.deepEqual(bytesOf(await binaryPromise), chromeBytes);

      channel.close();
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().primaryState === "closed",
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("buffer sources match Chrome for detached, shared, and resizable inputs", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page);
    try {
      const foreign = vm.runInNewContext(`[
        Uint8Array.of(1, 2, 3).buffer,
        new Uint8Array(Uint8Array.of(0, 4, 5, 0).buffer, 1, 2),
        new DataView(Uint8Array.of(0, 6, 7, 0).buffer, 1, 2)
      ]`);
      for (const data of foreign) channel.send(data);
      const detached = new ArrayBuffer(4);
      const emptyInputs = [detached, new Uint8Array(detached), new DataView(detached)];
      structuredClone(detached, { transfer: [detached] });
      for (const data of emptyInputs) channel.send(data);
      for (const kind of ["detached-buffer", "detached-view", "detached-dataview"]) {
        const message = waitForMessage(channel, (data) => typeof data !== "string");
        assert.equal(
          await page.evaluate((value) => window.chromeE2E.sendBufferSource(value), kind),
          null,
        );
        assert.deepEqual(bytesOf(await message), []);
      }
      const shared = new SharedArrayBuffer(4);
      const resizable = new ArrayBuffer(4, { maxByteLength: 8 });
      for (const [kind, data] of [
        ["shared-view", new Uint8Array(shared)],
        ["shared-dataview", new DataView(shared)],
        ["resizable-buffer", resizable],
        ["resizable-view", new Uint8Array(resizable)],
        ["resizable-dataview", new DataView(resizable)],
      ]) {
        assert.throws(() => channel.send(data), TypeError);
        assert.equal(
          await page.evaluate((value) => window.chromeE2E.sendBufferSource(value), kind),
          "TypeError",
        );
      }
      channel.send("after buffer sources");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("after buffer sources"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
      const { binaries } = await page.evaluate(() => window.chromeE2E.snapshot());
      assert.deepEqual(
        binaries,
        [[1, 2, 3], [4, 5], [6, 7], [], [], []].map((bytes) => ({
          kind: "ArrayBuffer",
          ...binarySignature(Uint8Array.from(bytes)),
        })),
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("pipelined signaling interoperates with Chrome in both offerer directions", async () => {
  for (const nodeOfferer of [true, false]) {
    await withPage(async (page) => {
      const peerConnection = new RTCPeerConnection();
      try {
        let channel;
        if (nodeOfferer) {
          channel = peerConnection.createDataChannel("pipeline");
          const [, offer] = await Promise.all([
            peerConnection.createOffer(),
            gatherLocalDescription(peerConnection, { type: "offer" }),
          ]);
          const answer = await page.evaluate(
            (value) => window.chromeE2E.acceptOffer(value, true),
            offer,
          );
          await peerConnection.setRemoteDescription(answer);
        } else {
          const incoming = waitFor(peerConnection, "datachannel");
          const offer = await page.evaluate(() =>
            window.chromeE2E.createOffer("pipeline", {}, true),
          );
          const [, , answer] = await Promise.all([
            peerConnection.setRemoteDescription(offer),
            peerConnection.createAnswer(),
            gatherLocalDescription(peerConnection, { type: "answer" }),
          ]);
          await page.evaluate((value) => window.chromeE2E.acceptAnswer(value), answer);
          channel = (await incoming).channel;
        }
        await waitForOpen(channel);
        channel.send("node pipeline");
        await page.waitForFunction(
          () => window.chromeE2E.snapshot().strings.includes("node pipeline"),
          null,
          { timeout: DEFAULT_TIMEOUT },
        );
        const message = waitForMessage(channel, (value) => value === "chrome pipeline");
        await page.evaluate(() => window.chromeE2E.sendString("chrome pipeline"));
        assert.equal(await message, "chrome pipeline");
      } finally {
        await closePair(page, peerConnection);
      }
    });
  }
});

function probeConfigurationInputs() {
  const inputs = {
    iterable: () => ({
      iceServers: new Set([Object.create({ urls: new Set(["stun:example.org"]) })]),
    }),
    enumeration: () => ({ iceTransportPolicy: { toString: () => "relay" } }),
    fraction: () => ({ iceCandidatePoolSize: 1.9 }),
    negativeFraction: () => ({ iceCandidatePoolSize: -0.9 }),
    bigint: () => ({ iceCandidatePoolSize: 1n }),
    certificate: () => ({ certificates: [{}] }),
    requiredUrl: () => ({ iceServers: [{ urls: undefined }] }),
    emptyPort: () => ({ iceServers: [{ urls: "stun:example.org:" }] }),
    emptyQuery: () => ({ iceServers: [{ urls: "stun:example.org?" }] }),
  };
  const results = {};
  for (const [name, configuration] of Object.entries(inputs)) {
    try {
      const peer = new RTCPeerConnection(configuration());
      try {
        const config = peer.getConfiguration();
        results[name] = {
          pool: config.iceCandidatePoolSize,
          policy: config.iceTransportPolicy,
          urls: config.iceServers.map((server) => server.urls),
        };
      } finally {
        peer.close();
      }
    } catch (error) {
      results[name] = error.name;
    }
  }
  return results;
}

test("configuration and candidate validation match Chrome without disrupting connected channels", async () => {
  await withPage(async (page) => {
    assert.deepEqual(probeConfigurationInputs(), await page.evaluate(probeConfigurationInputs));
    const { channel, peerConnection } = await connectNodeOfferer(page);
    try {
      const before = peerConnection.remoteDescription.sdp;
      const browserBefore = await page.evaluate(() => window.chromeE2E.remoteDescription().sdp);
      const line = "candidate:1 1 udp 2113929471 127.0.0.1 12345 typ host";
      for (const suffix of ["\r\na=ice-pwd:injected", "\na=x-injected:yes", "\0", "\t"]) {
        const candidate = { candidate: line + suffix, sdpMLineIndex: 0 };
        await assert.rejects(peerConnection.addIceCandidate(candidate), { name: "OperationError" });
        const browserError = await page.evaluate(async (value) => {
          try {
            await window.chromeE2E.addRemoteCandidate(value);
            return "accepted";
          } catch (error) {
            return error.name;
          }
        }, candidate);
        assert.equal(browserError, "OperationError");
        assert.equal(peerConnection.remoteDescription.sdp, before);
        assert.equal(
          await page.evaluate(() => window.chromeE2E.remoteDescription().sdp),
          browserBefore,
        );
      }
      const candidate = { candidate: `${line}\r\n`, sdpMLineIndex: 0 };
      await peerConnection.addIceCandidate(candidate);
      await page.evaluate((value) => window.chromeE2E.addRemoteCandidate(value), candidate);
      channel.send("after invalid inputs");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("after invalid inputs"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
      const received = waitForMessage(channel, (value) => value === "still connected");
      await page.evaluate(() => window.chromeE2E.sendString("still connected"));
      assert.equal(await received, "still connected");
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("Chrome offerer interoperates with Node for text, binary, and close", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectChromeOfferer(page);
    channel.binaryType = "arraybuffer";
    try {
      const textPromise = waitForMessage(channel, (data) => data === "chrome-offerer");
      await page.evaluate(() => window.chromeE2E.sendString("chrome-offerer"));
      assert.equal(await textPromise, "chrome-offerer");

      channel.send("node-answerer");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("node-answerer"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );

      const closePromise = waitFor(channel, "close");
      await page.evaluate(() => window.chromeE2E.closePrimary());
      await closePromise;
      assert.equal(channel.readyState, "closed");
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("negotiated channels and reliability options match Chrome", async () => {
  await withPage(async (page) => {
    await page.evaluate(() => {
      window.chromeE2E.reset();
      window.chromeE2E.prepareNegotiated({
        label: "negotiated",
        negotiated: true,
        id: 42,
        protocol: "neg-v1",
      });
    });
    const peerConnection = new RTCPeerConnection();
    let dataChannelEvents = 0;
    peerConnection.addEventListener("datachannel", () => {
      dataChannelEvents += 1;
    });
    const channel = peerConnection.createDataChannel("negotiated", {
      negotiated: true,
      id: 42,
      protocol: "neg-v1",
    });
    try {
      const offer = await gatherLocalDescription(
        peerConnection,
        await peerConnection.createOffer(),
      );
      const answer = await page.evaluate(
        (remoteOffer) => window.chromeE2E.acceptOfferExisting(remoteOffer),
        offer,
      );
      await peerConnection.setRemoteDescription(answer);
      await waitForOpen(channel);
      const snapshot = await page.evaluate(() => window.chromeE2E.snapshot());
      assert.equal(channel.id, 42);
      assert.equal(channel.negotiated, true);
      assert.equal(snapshot.channels[0].id, 42);
      assert.equal(snapshot.channels[0].negotiated, true);
      assert.equal(dataChannelEvents, 0);
      assert.equal(snapshot.dataChannelEvents, 0);
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const nodePair = await connectNodeOfferer(page, "node-unordered", {
      ordered: false,
      maxRetransmits: 0,
      protocol: "unordered-r0",
    });
    try {
      const snapshot = await page.evaluate(() => window.chromeE2E.snapshot());
      assert.deepEqual(
        {
          ordered: snapshot.channels[0].ordered,
          maxRetransmits: snapshot.channels[0].maxRetransmits,
          maxPacketLifeTime: snapshot.channels[0].maxPacketLifeTime,
          protocol: snapshot.channels[0].protocol,
        },
        {
          ordered: false,
          maxRetransmits: 0,
          maxPacketLifeTime: null,
          protocol: "unordered-r0",
        },
      );
    } finally {
      await closePair(page, nodePair.peerConnection);
    }
  });

  await withPage(async (page) => {
    const chromePair = await connectChromeOfferer(page, "chrome-lifetime", {
      ordered: false,
      maxPacketLifeTime: 500,
      protocol: "unordered-life",
    });
    try {
      assert.deepEqual(
        {
          ordered: chromePair.channel.ordered,
          maxRetransmits: chromePair.channel.maxRetransmits,
          maxPacketLifeTime: chromePair.channel.maxPacketLifeTime,
          protocol: chromePair.channel.protocol,
        },
        {
          ordered: false,
          maxRetransmits: null,
          maxPacketLifeTime: 500,
          protocol: "unordered-life",
        },
      );
    } finally {
      await closePair(page, chromePair.peerConnection);
    }
  });
});

test("Unicode and ordered bursts preserve message contents", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "messages");
    try {
      const nodeUnicode = "Node -> Chrome: Istanbul, 你好, مرحبا, 👩🏽‍💻, e\u0301, nul:\u0000:end";
      channel.send(nodeUnicode);
      await page.waitForFunction(
        (expected) => window.chromeE2E.snapshot().strings.includes(expected),
        nodeUnicode,
        { timeout: DEFAULT_TIMEOUT },
      );

      const chromeUnicode = "Chrome -> Node: Καλημέρα, 日本語, 🚀, café, nul:\u0000:end";
      const unicodePromise = waitForMessage(channel, (data) => data === chromeUnicode);
      await page.evaluate((value) => window.chromeE2E.sendString(value), chromeUnicode);
      assert.equal(await unicodePromise, chromeUnicode);

      const count = 250;
      const nodeExpected = Array.from(
        { length: count },
        (_, index) => `N:${String(index).padStart(4, "0")}`,
      );
      for (const value of nodeExpected) channel.send(value);
      await page.waitForFunction(
        ({ prefix, expectedCount }) =>
          window.chromeE2E.snapshot().strings.filter((value) => value.startsWith(prefix)).length ===
          expectedCount,
        { prefix: "N:", expectedCount: count },
        { timeout: DEFAULT_TIMEOUT },
      );
      const nodeReceivedByChrome = (
        await page.evaluate(() => window.chromeE2E.snapshot())
      ).strings.filter((value) => value.startsWith("N:"));
      assert.deepEqual(nodeReceivedByChrome, nodeExpected);

      const chromeExpected = Array.from(
        { length: count },
        (_, index) => `B:${String(index).padStart(4, "0")}`,
      );
      const burstPromise = collectStrings(channel, count, "B:");
      await page.evaluate(
        ({ prefix, messageCount }) => window.chromeE2E.sendStringBurst(prefix, messageCount),
        { prefix: "B:", messageCount: count },
      );
      assert.deepEqual(await burstPromise, chromeExpected);
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("Node enforces and Chrome interoperates at the negotiated message-size boundary", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "message-size");
    channel.binaryType = "arraybuffer";
    try {
      const snapshot = await page.evaluate(() => window.chromeE2E.snapshot());
      const limit = snapshot.maxMessageSize;
      assert.equal(limit, 262144);
      assert.equal(peerConnection.sctp.maxMessageSize, limit);

      const payload = new Uint8Array(limit);
      for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
      const expected = binarySignature(payload);

      channel.send(payload);
      await page.waitForFunction(
        (signature) =>
          window.chromeE2E.snapshot().binaries.some(
            (value) =>
              JSON.stringify(value) ===
              JSON.stringify({
                kind: "ArrayBuffer",
                ...signature,
              }),
          ),
        expected,
        { timeout: DEFAULT_TIMEOUT },
      );

      const reversePromise = waitForMessage(
        channel,
        (data) => typeof data !== "string" && data.byteLength === limit,
      );
      await page.evaluate((size) => window.chromeE2E.sendLarge(size), limit);
      assert.deepEqual(binarySignature(await reversePromise), expected);

      assert.throws(
        () => channel.send(new Uint8Array(limit + 1)),
        (error) => error instanceof TypeError,
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("Blob conversion, bufferedAmount drain, and send-then-close interoperate", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "blob");
    channel.binaryType = "blob";
    try {
      const chromeBytes = [9, 8, 7, 6, 5];
      const blobPromise = waitForMessage(channel, (data) => data instanceof Blob);
      await page.evaluate((value) => window.chromeE2E.sendBinaryAsBlob(value), chromeBytes);
      const blob = await blobPromise;
      assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], chromeBytes);
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "buffered");
    channel.binaryType = "arraybuffer";
    try {
      const count = 512;
      const size = 8192;
      channel.bufferedAmountLowThreshold = 1;
      const lowPromise = waitFor(channel, "bufferedamountlow", () => true, 60000);
      const payload = new Uint8Array(size);
      for (let index = 0; index < count; index += 1) channel.send(payload);
      assert.equal(channel.bufferedAmount, count * size);
      await lowPromise;
      assert.equal(channel.bufferedAmount, 0);
      await page.waitForFunction(
        (expected) => window.chromeE2E.snapshot().binaries.length === expected,
        count,
        { timeout: 60000 },
      );

      let received = 0;
      const reversePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          channel.removeEventListener("message", onMessage);
          reject(new Error(`Timed out receiving binary burst: ${received}/${count}`));
        }, 60000);
        function onMessage({ data }) {
          if (typeof data === "string") return;
          received += 1;
          if (received !== count) return;
          clearTimeout(timer);
          channel.removeEventListener("message", onMessage);
          resolve();
        }
        channel.addEventListener("message", onMessage);
      });
      await page.evaluate(
        ({ messageCount, messageSize }) =>
          window.chromeE2E.sendBinaryBurst(messageCount, messageSize),
        { messageCount: count, messageSize: size },
      );
      await reversePromise;
      await page.waitForFunction(
        () => {
          const state = window.chromeE2E.snapshot();
          return state.bufferedAmountLow && state.bufferedAmount === 0;
        },
        null,
        { timeout: 60000 },
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "send-close");
    try {
      channel.send("node-last-message");
      channel.close();
      await page.waitForFunction(
        () => {
          const state = window.chromeE2E.snapshot();
          return state.strings.includes("node-last-message") && state.primaryState === "closed";
        },
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "chrome-send-close");
    try {
      const messagePromise = waitForMessage(channel, (data) => data === "chrome-last-message");
      const closePromise = waitFor(channel, "close");
      await page.evaluate(() => window.chromeE2E.sendAndClose("chrome-last-message"));
      await messagePromise;
      await closePromise;
      assert.equal(channel.readyState, "closed");
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("multiple channels keep matching stream identifiers", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "primary");
    const extraChannels = [];
    try {
      for (let index = 0; index < 8; index += 1) {
        extraChannels.push(peerConnection.createDataChannel(`extra-${index}`));
      }
      await Promise.all(extraChannels.map(waitForOpen));
      await page.waitForFunction(() => window.chromeE2E.snapshot().channelCount === 9, null, {
        timeout: DEFAULT_TIMEOUT,
      });
      const nodeIds = [channel, ...extraChannels].map((value) => value.id);
      const chromeIds = (await page.evaluate(() => window.chromeE2E.snapshot())).channelIds;
      assert.equal(new Set(nodeIds).size, 9);
      assert.deepEqual(chromeIds, nodeIds);
    } finally {
      for (const extraChannel of extraChannels) extraChannel.close();
      await closePair(page, peerConnection);
    }
  });
});

// Resolves once data uses a candidate pair with the credentials of the applied descriptions.
async function waitForRestartedPair(peerConnection) {
  const { iceTransport } = peerConnection.sctp.transport;
  const signal = AbortSignal.timeout(DEFAULT_TIMEOUT);
  for (;;) {
    const pair = iceTransport.getSelectedCandidatePair();
    if (
      pair?.local.usernameFragment === iceUfrag(peerConnection.localDescription) &&
      pair.remote.usernameFragment === iceUfrag(peerConnection.remoteDescription)
    ) {
      return;
    }
    await once(iceTransport, "selectedcandidatepairchange", { signal });
  }
}

test("ICE restart remains live when initiated by either peer", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "node-restart");
    try {
      const oldLocalUfrag = iceUfrag(peerConnection.localDescription);
      const oldRemoteUfrag = iceUfrag(peerConnection.remoteDescription);
      peerConnection.restartIce();
      const offer = await gatherRestartedDescription(
        peerConnection,
        await peerConnection.createOffer(),
      );
      assert.notEqual(iceUfrag(offer), oldLocalUfrag);
      const answer = await page.evaluate(
        (remoteOffer) => window.chromeE2E.acceptRestartOffer(remoteOffer),
        offer,
      );
      assert.notEqual(iceUfrag(answer), oldRemoteUfrag);
      await peerConnection.setRemoteDescription(answer);
      await waitForRestartedPair(peerConnection);

      const messagePromise = waitForMessage(channel, (data) => data === "after-node-restart");
      await page.evaluate(() => window.chromeE2E.sendString("after-node-restart"));
      await messagePromise;
      channel.send("reply-after-node-restart");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("reply-after-node-restart"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
      assert.equal(channel.readyState, "open");
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectChromeOfferer(page, "chrome-restart");
    try {
      const oldLocalUfrag = iceUfrag(peerConnection.localDescription);
      const oldRemoteUfrag = iceUfrag(peerConnection.remoteDescription);
      const offer = await page.evaluate(() => window.chromeE2E.createRestartOffer());
      assert.notEqual(iceUfrag(offer), oldRemoteUfrag);
      await peerConnection.setRemoteDescription(offer);
      const answer = await gatherRestartedDescription(
        peerConnection,
        await peerConnection.createAnswer(),
      );
      assert.notEqual(iceUfrag(answer), oldLocalUfrag);
      await page.evaluate((remoteAnswer) => window.chromeE2E.acceptAnswer(remoteAnswer), answer);
      await waitForRestartedPair(peerConnection);

      const messagePromise = waitForMessage(channel, (data) => data === "after-chrome-restart");
      await page.evaluate(() => window.chromeE2E.sendString("after-chrome-restart"));
      await messagePromise;
      channel.send("reply-after-chrome-restart");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("reply-after-chrome-restart"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
      assert.equal(channel.readyState, "open");
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

// Chrome only uses the candidates of the section that carries the bundle, which is audio here.
test("a page with audio and data connects through the candidates of either peer", async () => {
  for (const [bundlePolicy, mode] of [
    ["balanced", "description"],
    ["max-bundle", "description"],
    ["balanced", "trickle"],
  ]) {
    await withPage(async (page) => {
      const peerConnection = new RTCPeerConnection();
      try {
        const candidates = [];
        peerConnection.addEventListener("icecandidate", ({ candidate }) => {
          if (candidate) candidates.push(candidate.toJSON());
        });
        const channelPromise = waitFor(peerConnection, "datachannel");
        const offer = await page.evaluate(
          (policy) => window.chromeE2E.createAudioOffer("audio-and-data", policy),
          bundlePolicy,
        );
        // Without its candidates, Node cannot reach the page first, as behind a NAT.
        await peerConnection.setRemoteDescription(stripIceCandidates(offer));
        const answer = await gatherLocalDescription(peerConnection);
        if (mode === "trickle") {
          await page.evaluate(
            (remoteAnswer) => window.chromeE2E.acceptAnswer(remoteAnswer),
            stripIceCandidates(answer),
          );
          for (const candidate of candidates) {
            await page.evaluate((init) => window.chromeE2E.addRemoteCandidate(init), candidate);
          }
        } else {
          await page.evaluate(
            (remoteAnswer) => window.chromeE2E.acceptAnswer(remoteAnswer),
            answer,
          );
        }
        const { channel } = await channelPromise;
        await waitForOpen(channel);

        // The answer to this restart lists its candidates in the audio section. Without
        // those of Node, Chrome cannot start the checks.
        peerConnection.restartIce();
        const restart = await gatherRestartedDescription(peerConnection);
        const reply = await page.evaluate(
          (remoteOffer) => window.chromeE2E.acceptRestartOffer(remoteOffer),
          stripIceCandidates(restart),
        );
        await peerConnection.setRemoteDescription(reply);
        await waitForRestartedPair(peerConnection);
        assert.equal(channel.readyState, "open");
      } finally {
        await closePair(page, peerConnection);
      }
    });
  }
});

// Runs in both environments.
async function probeRejectedData() {
  const results = [];
  const describe = async (peer) => {
    await peer.setLocalDescription();
    // Chrome does not always finish gathering.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { type, sdp } = peer.localDescription;
    return { type, sdp };
  };
  const reject = ({ type, sdp }) => ({
    type,
    sdp: sdp
      .replace(/^a=group:BUNDLE .*\r\n/m, "")
      .replace(/^m=application \d+ /m, "m=application 0 "),
  });
  for (const side of ["first answer", "answer", "offer"]) {
    const local = new RTCPeerConnection();
    const remote = new RTCPeerConnection();
    const channel = local.createDataChannel("rejected");
    const events = [];
    for (const type of ["closing", "error", "close"])
      channel.addEventListener(type, () => events.push(type));
    if (side !== "first answer") {
      const opened = new Promise((resolve) => channel.addEventListener("open", resolve));
      await remote.setRemoteDescription(await describe(local));
      await local.setRemoteDescription(await describe(remote));
      await opened;
    }
    if (side === "offer") {
      await local.setRemoteDescription(reject(await describe(remote)));
      await local.setLocalDescription();
    } else {
      await remote.setRemoteDescription(await describe(local));
      await local.setRemoteDescription(reject(await describe(remote)));
    }
    results.push([side, local.signalingState, local.sctp, channel.readyState]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    results.push([events, local.connectionState, local.iceConnectionState]);
    local.close();
    remote.close();
  }
  return results;
}

test("a rejected data section ends the channels as in Chrome", async () => {
  await withPage(async (page) => {
    const browser = await page.evaluate(probeRejectedData);
    assert.deepEqual(await probeRejectedData(), browser);
  });
});

test("Chrome closure propagates to Node", async () => {
  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "close");
    try {
      const closePromise = waitFor(channel, "close");
      await page.evaluate(() => window.chromeE2E.closePeer());
      await closePromise;
      assert.equal(channel.readyState, "closed");
    } finally {
      peerConnection.close();
    }
  });
});

test("mixed channel modes remain stable in one Node process", async () => {
  await withPage(async (page) => {
    await page.evaluate(() => {
      window.chromeE2E.reset();
      window.chromeE2E.prepareNegotiated({
        label: "mixed-negotiated",
        negotiated: true,
        id: 42,
      });
    });
    const peerConnection = new RTCPeerConnection();
    const channel = peerConnection.createDataChannel("mixed-negotiated", {
      negotiated: true,
      id: 42,
    });
    try {
      const offer = await gatherLocalDescription(
        peerConnection,
        await peerConnection.createOffer(),
      );
      const answer = await page.evaluate(
        (remoteOffer) => window.chromeE2E.acceptOfferExisting(remoteOffer),
        offer,
      );
      await peerConnection.setRemoteDescription(answer);
      await waitForOpen(channel);
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "mixed-retransmits", {
      ordered: false,
      maxRetransmits: 0,
    });
    try {
      channel.send("unreliable");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("unreliable"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectChromeOfferer(page, "mixed-lifetime", {
      ordered: false,
      maxPacketLifeTime: 500,
    });
    try {
      const messagePromise = waitForMessage(channel, (data) => data === "lifetime");
      await page.evaluate(() => window.chromeE2E.sendString("lifetime"));
      await messagePromise;
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "mixed-buffered");
    channel.binaryType = "blob";
    try {
      const blobPromise = waitForMessage(channel, (data) => data instanceof Blob);
      await page.evaluate(() => window.chromeE2E.sendBinaryAsBlob([1, 3, 5, 7, 9]));
      assert.deepEqual(
        [...new Uint8Array(await (await blobPromise).arrayBuffer())],
        [1, 3, 5, 7, 9],
      );

      channel.bufferedAmountLowThreshold = 1;
      const lowPromise = waitFor(channel, "bufferedamountlow");
      const payload = new Uint8Array(4096);
      for (let index = 0; index < 64; index += 1) channel.send(payload);
      await lowPromise;
      assert.equal(channel.bufferedAmount, 0);
      await page.waitForFunction(() => window.chromeE2E.snapshot().binaries.length === 64, null, {
        timeout: DEFAULT_TIMEOUT,
      });
    } finally {
      await closePair(page, peerConnection);
    }
  });

  await withPage(async (page) => {
    const { channel, peerConnection } = await connectNodeOfferer(page, "mixed-ordinary");
    try {
      const messagePromise = waitForMessage(channel, (data) => data === "ordinary-after-mixed");
      await page.evaluate(() => window.chromeE2E.sendString("ordinary-after-mixed"));
      assert.equal(await messagePromise, "ordinary-after-mixed");
    } finally {
      await closePair(page, peerConnection);
    }
  });
});

test("candidate-by-candidate trickle ICE interoperates in both offerer directions", async () => {
  await withPage(async (page) => {
    const pair = await connectNodeOffererTrickle(page);
    try {
      assert.doesNotMatch(pair.offer.sdp, /^a=candidate:/m);
      assert.doesNotMatch(pair.answer.sdp, /^a=candidate:/m);
      assert.ok(pair.candidateCounts.nodeCandidateCount > 0);
      assert.ok(pair.candidateCounts.chromeCandidateCount > 0);

      const messagePromise = waitForMessage(pair.channel, (data) => data === "node-trickle-open");
      await page.evaluate(() => window.chromeE2E.sendString("node-trickle-open"));
      assert.equal(await messagePromise, "node-trickle-open");
    } finally {
      await closePair(page, pair.peerConnection);
    }
  });

  await withPage(async (page) => {
    const pair = await connectChromeOffererTrickle(page);
    try {
      assert.doesNotMatch(pair.offer.sdp, /^a=candidate:/m);
      assert.doesNotMatch(pair.answer.sdp, /^a=candidate:/m);
      assert.ok(pair.candidateCounts.nodeCandidateCount > 0);
      assert.ok(pair.candidateCounts.chromeCandidateCount > 0);

      pair.channel.send("chrome-trickle-open");
      await page.waitForFunction(
        () => window.chromeE2E.snapshot().strings.includes("chrome-trickle-open"),
        null,
        { timeout: DEFAULT_TIMEOUT },
      );
    } finally {
      await closePair(page, pair.peerConnection);
    }
  });
});

test("20 alternating offerer negotiations remain stable", async () => {
  for (let index = 0; index < 20; index += 1) {
    await withPage(async (page) => {
      const offerer = index % 2 === 0 ? "Node" : "Chrome";
      let pair;
      try {
        pair =
          offerer === "Node"
            ? await connectNodeOfferer(page, `cycle-${index}`)
            : await connectChromeOfferer(page, `cycle-${index}`);
        const expected = `cycle-${index}`;
        const messagePromise = waitForMessage(pair.channel, (data) => data === expected);
        await page.evaluate((value) => window.chromeE2E.sendString(value), expected);
        await messagePromise;
      } catch (error) {
        throw withContext(error, `cycle ${index + 1}/20 (${offerer} offerer)`);
      } finally {
        if (pair) {
          await closeChannelGracefully(page, pair.channel);
          await closePair(page, pair.peerConnection);
        }
      }
    });
  }
});
