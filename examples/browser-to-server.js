"use strict";

// A browser page that talks to Node.js over a data channel. The page sends its
// offer in one HTTP request and gets the answer back, so no WebSocket or
// signaling service is needed. The channel is unordered and never resends, as
// games use it for positions.
//
//   node examples/browser-to-server.js
//   open http://localhost:8080

const { once } = require("node:events");
const http = require("node:http");
const { RTCPeerConnection } = require("..");

const PORT = Number(process.env.PORT ?? 8080);
const MAX_OFFER_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 30_000;

const PAGE = `<!doctype html>
<title>WebRTC data channel to Node.js</title>
<pre id="log"></pre>
<script type="module">
  const log = (text) => { document.getElementById("log").textContent += text + "\\n"; };
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("game", { ordered: false, maxRetransmits: 0 });
  channel.onopen = () => setInterval(() => channel.send(String(performance.now())), 1000);
  channel.onmessage = ({ data }) => log("round trip: " + (performance.now() - data).toFixed(1) + " ms");
  peer.onconnectionstatechange = () => log(peer.connectionState);

  await peer.setLocalDescription();
  // The browser's own candidates are not needed: it connects to those in the answer.
  const response = await fetch("/offer", { method: "POST", body: JSON.stringify(peer.localDescription) });
  await peer.setRemoteDescription(await response.json());
</script>
`;

// Aborting the setup closes the peer, for browsers that leave before they connect.
async function answer(offer, setup) {
  const peer = new RTCPeerConnection();
  const timeout = setTimeout(() => setup.abort(), CONNECT_TIMEOUT_MS);
  setup.signal.addEventListener("abort", () => peer.close());
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "connected") clearTimeout(timeout);
    if (peer.connectionState === "failed") setup.abort();
  });
  peer.addEventListener("datachannel", ({ channel }) => {
    channel.addEventListener("message", ({ data }) => channel.send(data));
  });

  try {
    await peer.setRemoteDescription(offer);
    await peer.setLocalDescription();
    if (!peer.sctp) throw new Error("The offer has no data channel");
    // Wait for every candidate, so that the answer carries them all.
    while (peer.iceGatheringState !== "complete") {
      await once(peer, "icegatheringstatechange", { signal: setup.signal });
    }
    return peer.localDescription;
  } catch (error) {
    clearTimeout(timeout);
    setup.abort();
    throw error;
  }
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request.setEncoding("utf8")) {
    body += chunk;
    if (body.length > MAX_OFFER_BYTES) throw new Error("The offer is too large");
  }
  return body;
}

http
  .createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/offer") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(PAGE);
      return;
    }
    const setup = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) setup.abort();
    });
    try {
      const description = await answer(JSON.parse(await readBody(request)), setup);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(description));
    } catch (error) {
      response.statusCode = 400;
      response.end(error.message);
    }
  })
  .listen(PORT, "localhost", function () {
    console.log(`Open http://localhost:${this.address().port}`);
  });
