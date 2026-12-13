"use strict";

const assert = require("node:assert/strict");

async function sendBufferedBursts(sender, onFirstLow) {
  const data = Buffer.alloc(16384);
  const count = 64;
  const thresholds = [0, 0, 256 * 1024, 256 * 1024, 0];
  const lows = [];
  for (const [round, threshold] of thresholds.entries()) {
    sender.bufferedAmountLowThreshold = threshold;
    const low = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing bufferedamountlow")), 10000);
      sender.addEventListener(
        "bufferedamountlow",
        () => {
          clearTimeout(timer);
          lows.push([sender.bufferedAmount, sender._native.bufferedAmount]);
          resolve();
        },
        { once: true },
      );
    });
    for (let index = 0; index < count; ++index) {
      data.writeUInt32LE(round * count + index);
      sender.send(data);
    }
    await low;
    // Refill synchronously before delivery of the first queued burst.
    if (round === 0) onFirstLow?.();
  }
  for (const [i, [visible, native]] of lows.entries()) {
    assert.ok(visible <= thresholds[i] && native <= thresholds[i], JSON.stringify(lows));
  }
  const total = thresholds.length * count;
  return { count: total, bytes: total * data.length };
}

module.exports = { sendBufferedBursts };
