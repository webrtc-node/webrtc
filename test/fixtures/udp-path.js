"use strict";
const dgram = require("node:dgram");

// A network path between two peers that can be cut, lose the datagrams that
// lose() picks, or hold every datagram for a delay in milliseconds. Each peer only learns the address of its own side of the path,
// so no packet can take another route.
async function udpPath(t) {
  const path = { cut: false, delay: 0, lose: () => false };
  const sides = [];
  let closed = false;
  for (let index = 0; index < 2; index += 1) {
    const socket = dgram.createSocket("udp4");
    await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
    t.after(() => {
      closed = true;
      socket.close();
    });
    sides.push({ socket, port: 0 });
  }
  // Side 0 stands for the first peer: the second peer sends to it.
  sides.forEach((side, index) => {
    const other = sides[1 - index];
    side.socket.on("message", (data) => {
      if (path.cut || !side.port || path.lose(data, 1 - index)) return;
      const forward = () => {
        if (!closed) other.socket.send(data, side.port, "127.0.0.1");
      };
      if (path.delay) setTimeout(forward, path.delay);
      else forward();
    });
  });
  // Replaces the candidates of a peer with the address of its side of the path.
  path.route = (index, description) => {
    // The ICE agent listens on every address, loopback included.
    const candidate = /^a=candidate:.* udp \d+ \d+\.\d+\.\d+\.\d+ (\d+) typ host/im;
    sides[index].port = Number(candidate.exec(description.sdp)[1]);
    const line = `a=candidate:1 1 UDP 2122252543 127.0.0.1 ${sides[index].socket.address().port} typ host\r\n`;
    const sdp = description.sdp.replace(/^a=candidate:.*\r\n/gm, "");
    return { type: description.type, sdp: sdp.replace(/^a=ice-ufrag:/m, `${line}a=ice-ufrag:`) };
  };
  return path;
}

module.exports = { udpPath };
