"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  assignWptSpecGroups,
  mergeWptSummaries,
  planIsolatedTests,
  shardForTest,
  validateWptSelectionTotal,
  wptSelectionDigest,
} = require("../scripts/wpt-sharding");

const root = path.resolve(__dirname, "..");
const shardRunner = path.join(__dirname, "fixtures", "wpt-shard-runner.js");

function runSelectionFixture(file, script, selector, expectedTotal) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc-node-wpt-selection-"));
  try {
    for (const child of ["common", "resources", "webrtc"])
      fs.mkdirSync(path.join(directory, child));
    fs.writeFileSync(path.join(directory, "common", "gc.js"), "");
    fs.writeFileSync(path.join(directory, "resources", "testharness.js"), "");
    fs.writeFileSync(path.join(directory, "webrtc", file), `<script>${script}</script>`);
    const results = path.join(directory, "results.json");
    const child = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "run-wpt-subset.js"), selector],
      {
        cwd: root,
        env: {
          ...process.env,
          WPT_DIR: directory,
          WPT_WORKER_RESULTS: results,
          WPT_IN_PROCESS: "1",
          WPT_CLEANUP_DELAY_MS: "1",
          WPT_EXPECTED_TOTAL: String(expectedTotal),
        },
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      },
    );
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return JSON.parse(fs.readFileSync(results, "utf8"));
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("webrtc-node-wpt-selection-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("bare WPT file targets preserve query variants and media exclusions", () => {
  const summary = runSelectionFixture(
    "RTCConfiguration-iceTransportPolicy.html",
    `
    test(() => assert_true(['?rest', '?interop-2026'].includes(location.search)), 'selected configuration check');
    if (location.search !== '?interop-2026') {
      test(() => assert_unreached('media test must be excluded'), 'iceTransportPolicy relay should prevent candidate gathering');
    }
  `,
    "webrtc/RTCConfiguration-iceTransportPolicy.html",
    2,
  );
  assert.equal(summary.pass, 2);
  assert.deepEqual(summary.results.map(({ file }) => file).sort(), [
    "webrtc/RTCConfiguration-iceTransportPolicy.html?interop-2026",
    "webrtc/RTCConfiguration-iceTransportPolicy.html?rest",
  ]);
});

test("bare WPT file targets retain separate include lists for each selected variant", () => {
  const summary = runSelectionFixture(
    "RTCPeerConnection-operations.https.html",
    `
    test(() => assert_equals(location.search, '?interop-2026'), 'createAnswer uses operations chain');
    test(() => assert_equals(location.search, '?rest'), 'createOffer uses operations chain');
    test(() => assert_unreached('unselected test must not run'), 'replaceTrack uses operations chain');
  `,
    "webrtc/RTCPeerConnection-operations.https.html",
    2,
  );
  assert.equal(summary.pass, 2);
});

test("explicit WPT subtest targets do not include tests with longer matching names", () => {
  const summary = runSelectionFixture(
    "selection.html",
    `
    test(() => {}, 'target');
    test(() => assert_unreached('prefix match must not run'), 'target with a longer name');
  `,
    "webrtc/selection.html#target",
    1,
  );
  assert.equal(summary.pass, 1);
});

test("WPT sandbox initializes the Window message handler for strict-mode tests", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc-node-wpt-sandbox-"));
  try {
    for (const child of ["common", "resources", "webrtc"]) {
      fs.mkdirSync(path.join(directory, child));
    }
    fs.writeFileSync(path.join(directory, "common", "gc.js"), "");
    fs.writeFileSync(path.join(directory, "resources", "testharness.js"), "");
    fs.writeFileSync(
      path.join(directory, "webrtc", "RTCDataChannel-send.html"),
      `<script>
        'use strict';
        test(() => {
          assert_equals(window.onmessage, null);
          const handler = () => {};
          onmessage = handler;
          assert_equals(window.onmessage, handler);
        }, 'Sending in ondatachannel should work');
      </script>`,
    );
    const results = path.join(directory, "results.json");
    const child = spawnSync(
      process.execPath,
      [
        path.join(root, "scripts", "run-wpt-subset.js"),
        "webrtc/RTCDataChannel-send.html#Sending in ondatachannel should work",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          WPT_DIR: directory,
          WPT_WORKER_RESULTS: results,
          WPT_IN_PROCESS: "1",
          WPT_CLEANUP_DELAY_MS: "1",
          WPT_EXPECTED_TOTAL: "1",
        },
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      },
    );
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.equal(JSON.parse(fs.readFileSync(results, "utf8")).pass, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function runShardedFixture(mode) {
  const output = path.join(
    os.tmpdir(),
    `webrtc-node-wpt-sharding-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  try {
    return spawnSync(
      process.execPath,
      [path.join(root, "scripts", "run-wpt-sharded.js"), "--shards=3", mode],
      {
        cwd: root,
        env: {
          ...process.env,
          WPT_RESULTS: output,
          WPT_SHARD_RUNNER: shardRunner,
        },
        encoding: "utf8",
      },
    );
  } finally {
    fs.rmSync(output, { force: true });
  }
}

function runWorkerFixture(t, script, selectors = ["webrtc/fixture.html"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpt-worker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const child of ["common", "resources", "webrtc"]) fs.mkdirSync(path.join(dir, child));
  fs.writeFileSync(path.join(dir, "resources", "testharness.js"), "");
  fs.writeFileSync(path.join(dir, "common", "gc.js"), "");
  fs.writeFileSync(path.join(dir, "webrtc", "fixture.html"), `<script>${script}</script>`);
  const file = path.join(dir, "results.json");
  const child = spawnSync(
    process.execPath,
    ["scripts/run-wpt-sharded.js", "--shards=3", ...selectors],
    {
      cwd: root,
      env: {
        ...process.env,
        WPT_DIR: dir,
        WPT_RESULTS: file,
        WPT_WORKER_RETRIES: "0",
        WPT_CLEANUP_DELAY_MS: "0",
      },
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
    },
  );
  assert.equal(child.error, undefined);
  return {
    child,
    file,
    summary: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null,
  };
}

test("shards await asynchronous cleanup and keep dependent tests together", (t) => {
  const { child, summary } = runWorkerFixture(
    t,
    `
    let cleaned = false;
    test(t => t.add_cleanup(() => new Promise(resolve => setTimeout(() => {
      cleaned = true;
      resolve();
    }, 25))), "register cleanup");
    test(() => assert_true(cleaned), "observe cleanup");
  `,
  );
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.equal(summary.pass, 2);
  assert.deepEqual(summary.shards.map((s) => s.total).sort(), [0, 0, 2]);
  assert.ok(Number.isInteger(summary.discoveryMs));
  assert.ok(summary.shards.every((s) => Number.isInteger(s.durationMs)));
});

test("cleanup failures reach the report even with an incomplete selection", (t) => {
  const { child, file, summary } = runWorkerFixture(
    t,
    `
    test(t => t.add_cleanup(async () => { throw new Error("fixture failure"); }), "cleanup");
  `,
  );
  assert.equal(child.status, 1);
  assert.equal(summary.fail, 1);
  assert.match(summary.results[0].message, /cleanup failed: fixture failure/);
  const output = path.join(path.dirname(file), "report.md");
  const report = spawnSync(
    process.execPath,
    ["scripts/write-wpt-report.js", "--results", file, "--output", output, "--smoke"],
    {
      cwd: root,
      env: { ...process.env, WPT_REPORT_STEP_SUMMARY: "0" },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(report.status, 1);
  const markdown = fs.readFileSync(output, "utf8");
  assert.match(markdown, /Incomplete or unexpected selection/);
  assert.match(markdown, /Shard timings/);
  assert.match(markdown, /fixture failure/);
});

test("approximate equality fails for values that are not finite", (t) => {
  const { child, summary } = runWorkerFixture(
    t,
    `
    test(() => assert_approx_equals(NaN, 5, 1), "NaN actual");
    test(() => assert_approx_equals(5, NaN, 1), "NaN expected");
    test(() => assert_approx_equals(Infinity, 5, 1), "infinite actual");
    test(() => assert_approx_equals(Infinity, Infinity, 1), "same infinity");
    test(() => assert_approx_equals(5.5, 5, 1), "close");
  `,
  );
  assert.equal(child.status, 1);
  const failed = summary.results.filter(({ status }) => status !== "PASS").map((r) => r.name);
  assert.deepEqual(failed.sort(), ["NaN actual", "NaN expected", "infinite actual"]);
});

test("only real exceptions satisfy the exception assertions", (t) => {
  const { child, summary } = runWorkerFixture(
    t,
    `
    const fake = (name, code) => ({ name, code, constructor: { name } });
    const raise = (error) => () => { throw error; };
    const errors = {
      "plain object": [fake("TypeError"), fake("InvalidStateError", 11)],
      "wrong class": [new RangeError(), Object.assign(new Error(), { name: "InvalidStateError" })],
      "renamed error": [Object.assign(new Error(), { name: "TypeError" }), new DOMException("", "AbortError")],
      "nothing useful": [null, "InvalidStateError"],
      real: [new TypeError(), new DOMException("", "InvalidStateError")],
    };
    for (const [name, [js, dom]] of Object.entries(errors)) {
      test(() => assert_throws_js(TypeError, raise(js)), name + ", js");
      test(() => assert_throws_dom("InvalidStateError", raise(dom)), name + ", dom");
      promise_test((t) => promise_rejects_js(t, TypeError, Promise.reject(js)), name + ", js promise");
      promise_test((t) => promise_rejects_dom(t, "InvalidStateError", Promise.reject(dom)), name + ", dom promise");
    }
    test(() => assert_throws_js(TypeError, () => null.member), "real, thrown by the engine");
  `,
  );
  assert.equal(child.status, 1);
  assert.equal(summary.results.length, 21, child.stdout + child.stderr);
  for (const { name, status, message } of summary.results) {
    assert.equal(status === "PASS", name.startsWith("real"), `${name}: ${status} ${message}`);
  }
});

test("one matching selector cannot hide an unknown exact subtest", (t) => {
  const { child } = runWorkerFixture(t, 'test(() => {}, "valid#name");', [
    "webrtc/fixture.html#valid#name",
    "webrtc/fixture.html#unknown",
  ]);
  assert.equal(child.status, 1);
  assert.match(child.stdout + child.stderr, /Unknown WPT subtest webrtc\/fixture.html#unknown/);
  assert.doesNotMatch(
    child.stdout + child.stderr,
    /Unknown WPT subtest webrtc\/fixture.html#valid/,
  );
});

test("WPT shard assignment is deterministic and exhaustive", () => {
  const shardCount = 3;
  const assignments = Array.from({ length: shardCount }, () => 0);

  for (let index = 0; index < 620; ++index) {
    const file = `webrtc/fixture-${index % 23}.html`;
    const name = `selected subtest ${index}`;
    const first = shardForTest(file, name, shardCount);
    const second = shardForTest(file, name, shardCount);
    assert.equal(first, second);
    assert.ok(first >= 0 && first < shardCount);
    assignments[first] += 1;
  }

  assert.equal(
    assignments.reduce((sum, count) => sum + count, 0),
    620,
  );
  assert.ok(Math.max(...assignments) - Math.min(...assignments) < 40);
});

test("isolated send-close cases avoid shards occupied by the long GC probes", () => {
  const gc = ["control", "live"].map((name) => ({ file: "webrtc/RTCDataChannel-GC.html", name }));
  const sends = Array.from({ length: 6 }, (_, index) => ({
    file: `webrtc/RTCDataChannel-send-close-${index}.window.js`,
    name: "send",
  }));
  const plan = planIsolatedTests([...sends, ...gc], 3);
  const occupied = new Set(gc.map(({ file, name }) => plan(file, name)));
  assert.equal(occupied.size, 2);
  for (const { file, name } of sends) assert.equal(occupied.has(plan(file, name)), false);
  assert.equal(plan("other", "test"), shardForTest("other", "test", 3));
});

test("WPT spec groups stay intact and are assigned by weight", () => {
  const groups = [
    { key: "dependent-file", weight: 7 },
    { key: "large-file", weight: 12 },
    { key: "small-file-a", weight: 3 },
    { key: "small-file-b", weight: 2 },
  ];
  const first = assignWptSpecGroups(groups, 3, [2, 1, 1]);
  const second = assignWptSpecGroups(groups, 3, [2, 1, 1]);

  assert.deepEqual([...first.assignments], [...second.assignments]);
  assert.equal(first.assignments.size, groups.length);
  assert.ok(first.assignments.has("dependent-file"));
  assert.equal(
    first.loads.reduce((sum, load) => sum + load, 0),
    28,
  );
});

test("WPT shard merger creates one strict result set", () => {
  const merged = mergeWptSummaries([
    {
      total: 2,
      pass: 2,
      fail: 0,
      results: [
        { file: "webrtc/b.html", name: "second", status: "PASS" },
        { file: "webrtc/a.html", name: "first", status: "PASS" },
      ],
    },
    {
      total: 1,
      pass: 1,
      fail: 0,
      results: [{ file: "webrtc/c.html", name: "third", status: "PASS" }],
    },
  ]);

  assert.equal(merged.total, 3);
  assert.equal(merged.pass, 3);
  assert.equal(merged.fail, 0);
  assert.equal(merged.shardCount, 2);
  assert.deepEqual(
    merged.results.map((result) => `${result.file}#${result.name}`),
    ["webrtc/a.html#first", "webrtc/b.html#second", "webrtc/c.html#third"],
  );
});

test("WPT shard merger rejects overlapping results", () => {
  const result = { file: "webrtc/a.html", name: "same", status: "PASS" };
  assert.throws(
    () =>
      mergeWptSummaries([
        { total: 1, pass: 1, fail: 0, results: [result] },
        { total: 1, pass: 1, fail: 0, results: [result] },
      ]),
    /duplicate WPT result/,
  );
});

test("WPT selection validation rejects an empty targeted run", () => {
  assert.throws(() => validateWptSelectionTotal(0), /selected no subtests/);
  assert.doesNotThrow(() => validateWptSelectionTotal(1));
});

test("WPT selection validation enforces an expected total", () => {
  assert.throws(() => validateWptSelectionTotal(3, 4), /selected 3 subtests, expected 4/);
  assert.doesNotThrow(() => validateWptSelectionTotal(4, 4));
});

test("WPT selection digest is deterministic and identity-sensitive", () => {
  const first = wptSelectionDigest(["b\0second", "a\0first"]);
  const second = wptSelectionDigest(["a\0first", "b\0second"]);
  assert.equal(first, second);
  assert.notEqual(first, wptSelectionDigest(["a\0first", "b\0changed"]));
});

function checkArtifact(t, results, args) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc-node-wpt-check-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "results.json");
  const total = results.length;
  fs.writeFileSync(file, JSON.stringify({ total, pass: total, fail: 0, results }));
  const child = spawnSync(
    process.execPath,
    [path.join(root, "scripts/check-wpt-results.js"), "--results", file, ...args],
    {
      env: { ...process.env, WPT_ALLOW_RETRIES: "1", WPT_EXPECTED_TOTAL: String(total) },
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.equal(child.error, undefined);
  return child;
}

test("smoke checks match each file, query and name exactly once in any order", (t) => {
  const results = require("../wpt-manifest.json")
    .smokeTests.map((test) => ({ ...test, status: "PASS" }))
    .reverse();
  const check = (rows) => checkArtifact(t, rows, ["--suite", "smoke"]);
  const valid = check(results);
  assert.equal(valid.status, 0, valid.stderr);
  const duplicate = check([results[1], ...results.slice(1)]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /duplicate WPT result/);
  const changed = check([
    { ...results[0], file: `${results[0].file}?different` },
    ...results.slice(1),
  ]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /identities do not match/);
});

test("full WPT checks reject replacement results and local count overrides", (t) => {
  const { expectedSelectedSubtests } = require("../wpt-manifest.json");
  const results = Array.from({ length: expectedSelectedSubtests }, (_, i) => ({
    file: "webrtc/fixture.html",
    name: `case ${i}`,
    status: "PASS",
  }));
  const replaced = checkArtifact(t, results, ["--suite", "selected"]);
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /identities do not match/);
  const partial = checkArtifact(t, results.slice(0, 1), ["--suite", "selected"]);
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /does not match expected/);
  assert.equal(checkArtifact(t, results.slice(0, 1), ["--expected-total", "1"]).status, 0);
});

test("strict WPT checks reject retries even when diagnostics allow them", (t) => {
  const results = require("../wpt-manifest.json").smokeTests.map((test) => ({
    ...test,
    status: "PASS",
  }));
  const args = ["--suite", "smoke", "--allow-retries"];
  results[0].retries = 1;
  const retried = checkArtifact(t, results, args);
  assert.equal(retried.status, 1);
  assert.match(retried.stderr, /worker retries were recorded/);
  results[0].retries = 0;
  results[0].retryAttempts = [{}];
  const inconsistent = checkArtifact(t, results, args);
  assert.equal(inconsistent.status, 1);
  assert.match(inconsistent.stderr, /invalid worker retry metadata/);
});

test("sharded WPT runner rejects an empty merged selection", () => {
  const result = runShardedFixture("empty");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /selected no subtests/);
});

test("sharded WPT runner permits empty shards when the merged selection is nonempty", () => {
  const result = runShardedFixture("single");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /WPT shards: 1\/1 passed across 3 shards/);
});
