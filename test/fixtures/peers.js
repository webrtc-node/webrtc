"use strict";

const { once } = require("node:events");
const { RTCPeerConnection } = require("../..");

// Two peers that trickle their candidates to each other.
function connectedPeers(t, configuration) {
  const peers = [new RTCPeerConnection(configuration), new RTCPeerConnection()];
  t.after(() => {
    for (const peer of peers) peer.close();
  });
  for (const [from, to] of [peers, peers.toReversed()]) {
    from.addEventListener("icecandidate", ({ candidate }) => {
      // A rolled-back offer leaves candidates that the other peer cannot use.
      if (candidate) to.addIceCandidate(candidate).catch(() => {});
    });
  }
  return peers;
}

async function exchange(offerer, answerer) {
  await offerer.setLocalDescription();
  await answerer.setRemoteDescription(offerer.localDescription);
  await answerer.setLocalDescription();
  await offerer.setRemoteDescription(answerer.localDescription);
}

function negotiated(peers, id = 0) {
  return peers.map((peer) => peer.createDataChannel(`channel ${id}`, { negotiated: true, id }));
}

async function opened(channels) {
  for (const channel of channels) if (channel.readyState !== "open") await once(channel, "open");
}

async function exchangeMessages([first, second]) {
  for (const [from, to] of [
    [first, second],
    [second, first],
  ]) {
    const received = once(to, "message");
    from.send("message");
    await received;
  }
}

async function gathered(peer) {
  while (peer.iceGatheringState !== "complete") await once(peer, "icegatheringstatechange");
}

const ufrag = (description) => /^a=ice-ufrag:(\S+)/m.exec(description.sdp)[1];

module.exports = {
  connectedPeers,
  exchange,
  exchangeMessages,
  gathered,
  negotiated,
  opened,
  ufrag,
};
