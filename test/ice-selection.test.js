"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { answerer, endpoint } = require("./fixtures/transport-parity");

function withoutTrickle(description, withhold = false) {
  const omit = withhold ? /^a=(ice-options:|candidate:|end-of-candidates)/ : /^a=ice-options:/;
  return {
    ...description,
    sdp: description.sdp
      .split("\r\n")
      .filter((line) => !omit.test(line))
      .join("\r\n"),
  };
}

async function connect(t, separate, mode) {
  const a = endpoint();
  t.after(() => a("stop"));
  const b = answerer(t, separate);
  const options = { negotiated: true, observeIce: mode !== "late" };
  await a("start", { ...options, offerer: true });
  assert.equal((await b("start", options)) !== process.pid, separate);
  const delayed = mode === "trickle";
  const offer = await a("description", { delayed });
  const before = await a("ice");
  await b("remote", delayed ? offer : withoutTrickle(offer));
  const answer = await b("description", { delayed });
  // Hold the answer until an actual check has reached the caller. The
  // caller knows this endpoint before it knows the answer's credentials.
  if (mode === "early-check") await b("checked");
  await a("remote", delayed ? answer : withoutTrickle(answer, mode === "asymmetric"));
  if (delayed) {
    await a("trickle", await b("candidates"));
    await b("trickle", await a("candidates"));
  }
  await Promise.all([a("open"), b("open")]);
  await a("send", "ping");
  await b("received");
  await b("send", "pong");
  await a("received");
  return { a, b, before };
}

// The native pair can change before its queued event reaches the facade.
async function settledIce(peer) {
  const end = Date.now() + 5000;
  let info = await peer("ice");
  while (!info.matchesSelection && Date.now() < end) {
    await delay(5);
    info = await peer("ice");
  }
  return info;
}

for (const separate of [true, false]) {
  for (const mode of ["full", "early-check", "trickle"]) {
    test(`selected pair and ICE event order with ${mode} signaling, separate=${separate}`, async (t) => {
      const { a, b, before } = await connect(t, separate, mode);
      assert.equal(before.state, "new");
      for (const peer of [a, b]) {
        const info = await settledIce(peer);
        const { changes, native, localType, remoteType, selections, matchesSelection } = info;
        assert.equal(native, true);
        assert.equal(localType, "host");
        // During trickle a connectivity check can arrive before the host candidate.
        assert.equal(matchesSelection, true, JSON.stringify(info));
        if (mode !== "trickle") assert.equal(remoteType, "host");
        const pairs = changes.filter(([type]) => type === "pair");
        // Several real pairs may succeed before nomination. Each transition
        // must have a different endpoint, including switches in the same state.
        assert.ok(pairs.length >= 1, JSON.stringify(changes));
        assert.equal(pairs.length, selections.length);
        for (let i = 1; i < selections.length; i++)
          assert.notEqual(selections[i], selections[i - 1]);
        assert.equal(pairs[0][3], true);
        for (const [, state, aggregate] of changes) assert.equal(state, aggregate);
        const selected = changes.indexOf(pairs[0]);
        assert.deepEqual(
          changes.slice(selected, selected + 3).map((c) => c[0]),
          ["pair", "transport", "ice"],
        );
      }
    });
  }
}
test("late ICE listeners do not replay earlier transitions", async (t) => {
  const { a, b } = await connect(t, true, "late");
  await Promise.all([a("observeIce"), b("observeIce")]);
  await delay(75);
  for (const peer of [a, b]) {
    const { changes, remoteType } = await peer("ice");
    assert.equal(remoteType, "host");
    assert.deepEqual(
      changes.filter(([, state]) => state === "checking"),
      [],
    );
  }
});
test("remote peer reflexive address stays private after an unrelated candidate", async (t) => {
  const { a, b } = await connect(t, true, "asymmetric");
  const before = await a("ice");
  await a("trickle", [
    { sdpMid: "0", candidate: "candidate:42 1 UDP 2113937151 127.0.0.1 9 typ host" },
  ]);
  const after = await a("ice");
  for (const entry of [before, after]) {
    assert.equal(entry.native, true);
    assert.equal(entry.remoteType, "prflx");
    assert.equal(entry.redacted, true);
    assert.ok(entry.remotePort > 0);
    assert.equal(entry.remoteRelatedAddressHidden, true);
    assert.equal(entry.remoteRelatedPort, 9);
    assert.ok(!entry.remoteList.includes("prflx"));
  }
  await a("trickle", await b("candidates"));
  const signaled = await a("ice");
  assert.equal(signaled.signaled, true);
  assert.equal(signaled.remoteMatches, true);
  assert.equal(signaled.matchesSelection, true);
  assert.equal(signaled.remotePort, before.remotePort);
});
