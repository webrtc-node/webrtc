"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { mergeWptSummaries, validateWptSelectionTotal } = require("./wpt-sharding");

const root = path.resolve(__dirname, "..");
const manifest = require("../wpt-manifest.json");
const args = process.argv.slice(2);
const shardArgument = args.find((value) => value.startsWith("--shards="));
const selectors = args.filter((value) => !value.startsWith("--shards="));
const shardCount = Number(
  shardArgument?.slice("--shards=".length) || process.env.WPT_SHARD_COUNT || 3,
);
const outputPath = path.resolve(process.env.WPT_RESULTS || path.join(root, "wpt-results.json"));
const runnerPath = path.resolve(
  process.env.WPT_SHARD_RUNNER || path.join(__dirname, "run-wpt-subset.js"),
);
const expectedTotal = process.env.WPT_EXPECTED_TOTAL
  ? Number(process.env.WPT_EXPECTED_TOTAL)
  : selectors.length === 0
    ? manifest.expectedSelectedSubtests
    : null;

function fail(message) {
  console.error(`WPT sharded run failed: ${message}`);
  process.exit(1);
}

if (!Number.isInteger(shardCount) || shardCount < 2) {
  fail("--shards must be an integer greater than one");
}
if (expectedTotal !== null && (!Number.isInteger(expectedTotal) || expectedTotal < 1)) {
  fail("WPT_EXPECTED_TOTAL must be a positive integer");
}

function tempResultsPath(index) {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return path.join(os.tmpdir(), `webrtc-node-wpt-shard-${index}-${unique}.json`);
}

function discoverOnce(plan, listing) {
  const full = selectors.length === 0;
  const args = full ? [path.join(__dirname, "check-wpt-selection.js")] : [runnerPath, ...selectors];
  const child = spawnSync(process.execPath, args, {
    cwd: root,
    env: {
      ...process.env,
      WPT_SHARD_PLAN: plan,
      WPT_IN_PROCESS: "0",
      WPT_LIST_TESTS: "1",
      WPT_WORKER_RESULTS: listing,
    },
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  if (child.status !== 0 || child.signal || !fs.existsSync(plan)) {
    throw new Error(`WPT discovery failed (${child.signal ?? child.status})`);
  }
}

function runShard(index, resultsPath, plan) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, ["--expose-gc", runnerPath, ...selectors], {
      cwd: root,
      env: {
        ...process.env,
        ...(plan && { WPT_SHARD_PLAN: plan, WPT_IN_PROCESS: "0" }),
        WPT_LOG_PREFIX: `[shard ${index + 1}/${shardCount}] `,
        WPT_SHARD_COUNT: String(shardCount),
        WPT_SHARD_INDEX: String(index),
        WPT_WORKER_RESULTS: resultsPath,
      },
      stdio: "inherit",
    });

    function finish(code, signal, error) {
      resolve({ index, error, code, signal, durationMs: Math.round(performance.now() - started) });
    }
    child.on("error", (error) => finish(null, null, error));
    child.on("exit", finish);
  });
}

function readShardSummary(resultsPath, outcome) {
  if (!fs.existsSync(resultsPath)) {
    return {
      total: 1,
      pass: 0,
      fail: 1,
      results: [
        {
          file: `wpt-shard-${outcome.index + 1}`,
          name: "shard process",
          status: "FAIL",
          message:
            outcome.error?.message ||
            (outcome.signal
              ? `shard terminated by ${outcome.signal}`
              : `shard exited with status ${outcome.code}`),
        },
      ],
    };
  }

  try {
    const summary = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
    if (
      (outcome.code !== 0 || outcome.signal || outcome.error) &&
      Array.isArray(summary.results) &&
      !summary.results.some((result) => result.status === "FAIL")
    ) {
      summary.results.push({
        file: `wpt-shard-${outcome.index + 1}`,
        name: "shard process",
        status: "FAIL",
        message:
          outcome.error?.message ||
          (outcome.signal
            ? `shard terminated by ${outcome.signal}`
            : `shard exited with status ${outcome.code}`),
      });
      summary.total = summary.results.length;
      summary.fail = summary.results.filter((result) => result.status === "FAIL").length;
    }
    return summary;
  } catch (error) {
    return {
      total: 1,
      pass: 0,
      fail: 1,
      results: [
        {
          file: `wpt-shard-${outcome.index + 1}`,
          name: "shard result artifact",
          status: "FAIL",
          message: error.message,
        },
      ],
    };
  }
}

async function main() {
  const resultPaths = Array.from({ length: shardCount }, (_, index) => tempResultsPath(index));
  const plan = process.env.WPT_SHARD_RUNNER ? null : tempResultsPath("plan");
  const listing = tempResultsPath("list");

  try {
    const started = performance.now();
    if (plan) discoverOnce(plan, listing);
    const discoveryMs = Math.round(performance.now() - started);
    const outcomes = await Promise.all(
      resultPaths.map((resultsPath, index) => runShard(index, resultsPath, plan)),
    );
    let summary;
    try {
      const shards = resultPaths.map((file, index) => readShardSummary(file, outcomes[index]));
      summary = mergeWptSummaries(shards);
      summary.discoveryMs = discoveryMs;
      summary.shards = shards.map(({ total, pass, fail }, index) => ({
        total,
        pass,
        fail,
        durationMs: outcomes[index].durationMs,
      }));
    } catch (error) {
      summary = {
        total: 1,
        pass: 0,
        fail: 1,
        shardCount,
        results: [
          {
            file: "wpt-shards",
            name: "merge result artifacts",
            status: "FAIL",
            message: error.message,
          },
        ],
      };
    }

    fs.writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`WPT shards: ${summary.pass}/${summary.total} passed across ${shardCount} shards`);

    if (summary.fail > 0) process.exitCode = 1;
    try {
      validateWptSelectionTotal(summary.total, expectedTotal);
    } catch (error) {
      console.error(`WPT sharded run failed: ${error.message}`);
      process.exitCode = 1;
    }
  } finally {
    for (const resultsPath of [...resultPaths, plan, listing].filter(Boolean)) {
      fs.rmSync(resultsPath, { force: true });
    }
  }
}

main().catch((error) => fail(error.message || String(error)));
