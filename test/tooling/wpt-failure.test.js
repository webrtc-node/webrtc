"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { describePeerStates } = require("../../scripts/wpt-failure");

test("failure diagnostics capture transport state without candidate or configuration data", () => {
  const candidate = { candidate: "private address" };
  const pc = {
    connectionState: "failed",
    iceConnectionState: "failed",
    iceGatheringState: "complete",
    signalingState: "stable",
    sctp: { state: "closed" },
    _localIceCandidates: [candidate],
    _remoteIceCandidates: [candidate, candidate],
    _native: { iceConnectionState: "failed", selectedCandidatePair: () => ({ local: candidate }) },
  };
  const report = describePeerStates([pc]);
  assert.match(report, /ice=failed/);
  assert.match(report, /sctp=closed/);
  assert.match(report, /candidates=1\/2/);
  assert.match(report, /selectedPair=true/);
  assert.doesNotMatch(report, /private address/);
  pc._native.selectedCandidatePair = () => {
    throw new Error("private address");
  };
  assert.match(describePeerStates([pc]), /native=unavailable/);
  assert.equal(describePeerStates([]), "");
  assert.equal(describePeerStates(Array(8).fill(pc)).match(/peer \d+/g).length, 4);
});
