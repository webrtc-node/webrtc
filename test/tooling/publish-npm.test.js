"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");

const script = path.resolve(__dirname, "../../scripts/publish-npm.js");

// Stands in for npm: records its arguments and never publishes.
const FAKE_NPM = `#!/usr/bin/env node
const args = process.argv.slice(2);
const fs = require("node:fs");
const path = require("node:path");
if (args[0] === "pack") {
  const { name } = JSON.parse(fs.readFileSync(path.join(args[1], "package.json"), "utf8"));
  const files = ["webrtc_node.node", "THIRD_PARTY_LICENSES", "dist/index.js", "index.d.ts"]
    .filter((file) => fs.existsSync(path.join(args[1], file)))
    .map((file) => ({ path: file, size: fs.statSync(path.join(args[1], file)).size }));
  console.log(JSON.stringify([{ name, files, shasum: "local" }]));
} else require("node:fs").appendFileSync(process.env.PUBLISH_LOG, JSON.stringify(args) + "\\n");
`;

const targetModule = path.resolve(__dirname, "../../dist/native/target.js");
const { PREBUILT_TARGETS, platformPackageName } = require(targetModule);
const targets = PREBUILT_TARGETS.map(({ target }) => target);
const options = {
  skip: process.platform === "win32" && "the fake npm is a script with a shebang",
};

// Runs the script on a release with all platform packages, after `change` edited it.
async function publish(t, change = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "publish-npm-"));
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, contents, options) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents, options);
  };
  const version = "1.2.3";
  const release = {
    main: {
      name: "@webrtc-node/webrtc",
      version,
      main: "dist/index.js",
      types: "index.d.ts",
      exports: { ".": { types: "./index.d.ts", require: "./dist/index.js" } },
      files: ["dist", "index.d.ts"],
      optionalDependencies: Object.fromEntries(
        targets.map((target) => [platformPackageName(target), version]),
      ),
    },
    platforms: Object.fromEntries(
      PREBUILT_TARGETS.map(({ target, os, cpu, libc }) => [
        target,
        {
          name: platformPackageName(target),
          version,
          os: [os],
          cpu: [cpu],
          ...(libc ? { libc: [libc] } : {}),
          main: "webrtc_node.node",
          files: ["webrtc_node.node", "THIRD_PARTY_LICENSES"],
        },
      ]),
    ),
    contents: {
      "dist/index.js": "main",
      "index.d.ts": "types",
      ...Object.fromEntries(
        targets.flatMap((target) => [
          [`npm-packages/${target}/webrtc_node.node`, "addon"],
          [`npm-packages/${target}/THIRD_PARTY_LICENSES`, "licenses"],
        ]),
      ),
    },
  };
  change(release);
  write("scripts/publish-npm.js", fs.readFileSync(script));
  write("bin/npm", FAKE_NPM, { mode: 0o755 });
  write("dist/native/target.js", `module.exports = require(${JSON.stringify(targetModule)});`);
  write(
    "scripts/prebuild-integrity.js",
    'Object.assign(exports, { moduleName: "webrtc_node.node", noticesName: "THIRD_PARTY_LICENSES" });',
  );
  for (const [file, contents] of Object.entries(release.contents)) write(file, contents);
  write("package.json", JSON.stringify(release.main));
  for (const [target, manifest] of Object.entries(release.platforms)) {
    write(`npm-packages/${target}/package.json`, JSON.stringify(manifest));
  }

  const log = path.join(root, "published.jsonl");
  const registry = `http://127.0.0.1:${server.address().port}`;
  const error = await promisify(execFile)(
    process.execPath,
    [path.join(root, "scripts/publish-npm.js"), `--registry=${registry}`],
    {
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
        PUBLISH_LOG: log,
      },
    },
  ).then(
    () => null,
    (error) => error,
  );
  const published = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse)
    : [];
  return { error, published, registry, requests };
}

test("packages are published to the registry that was checked", options, async (t) => {
  const { error, published, registry, requests } = await publish(t);
  assert.equal(error, null);
  assert.equal(requests.length, targets.length + 1);
  assert.equal(published.length, targets.length + 1);
  // The main package comes last, so that it never points at a missing binary.
  assert.ok(published.slice(0, -1).every((args) => args[1].includes("npm-packages")));
  assert.ok(!published.at(-1)[1].includes("npm-packages"));
  for (const args of published) {
    assert.equal(args[0], "publish");
    assert.ok(args.includes(`--registry=${registry}/`));
    // npm prefers the registry of the scope, if one is configured.
    assert.ok(args.includes(`--@webrtc-node:registry=${registry}/`));
  }
});

const [target] = targets;
const incomplete = {
  "a missing platform package": [
    ({ platforms, contents }) => {
      delete platforms[target];
      delete contents[`npm-packages/${target}/webrtc_node.node`];
      delete contents[`npm-packages/${target}/THIRD_PARTY_LICENSES`];
    },
    /missing platform packages/,
  ],
  "an unexpected platform package": [
    ({ platforms }) => {
      platforms.other = { name: "@webrtc-node/webrtc-other", version: "1.2.3" };
    },
    /unexpected platform packages: other/,
  ],
  "a platform package of another version": [
    ({ platforms }) => {
      platforms[target].version = "1.2.2";
    },
    /not @webrtc-node\/webrtc-.*@1\.2\.3/,
  ],
  "a platform package under the wrong target": [
    ({ platforms }) => {
      platforms[target].name = platformPackageName(targets[1]);
    },
    /contains @webrtc-node/,
  ],
  "a platform package for another system": [
    ({ platforms }) => {
      platforms[target].os = ["aix"];
    },
    /describes another platform/,
  ],
  "a platform package that does not contain the addon": [
    ({ contents }) => delete contents[`npm-packages/${target}/webrtc_node.node`],
    /would be published without webrtc_node\.node/,
  ],
  "a platform package with an empty addon": [
    ({ contents }) => {
      contents[`npm-packages/${target}/webrtc_node.node`] = "";
    },
    /would be published without webrtc_node\.node/,
  ],
  "a platform package without the licenses of its libraries": [
    ({ contents }) => delete contents[`npm-packages/${target}/THIRD_PARTY_LICENSES`],
    /would be published without THIRD_PARTY_LICENSES/,
  ],
  "a main package that was not built": [
    ({ contents }) => delete contents["dist/index.js"],
    /webrtc would be published without dist\/index\.js/,
  ],
  "a platform package that is not linked": [
    ({ main }) => delete main.optionalDependencies[platformPackageName(target)],
    /optionalDependencies do not match/,
  ],
  "a link to another version": [
    ({ main }) => {
      main.optionalDependencies[platformPackageName(target)] = "1.2.2";
    },
    /package\.json links/,
  ],
  "a main package without links": [
    ({ main }) => delete main.optionalDependencies,
    /has no optionalDependencies/,
  ],
};
for (const [name, [change, message]] of Object.entries(incomplete)) {
  test(`nothing is published with ${name}`, options, async (t) => {
    const { error, published, requests } = await publish(t, change);
    assert.equal(error?.code, 1);
    assert.match(error.stderr, message);
    assert.deepEqual(requests, []);
    assert.deepEqual(published, []);
  });
}

test("the license file names every library that the addon contains", () => {
  const root = path.resolve(__dirname, "../..");
  const notices = fs.readFileSync(path.join(root, "THIRD_PARTY_LICENSES"), "utf8");
  const pins = fs.readFileSync(path.join(root, "src/native/verify-libdatachannel.cmake"), "utf8");
  const submodules = /REQUIRED_SUBMODULES ([^)]+)\)/.exec(pins)[1].split(/\s+/);
  const names = [
    "libdatachannel",
    ...submodules.map((directory) => path.posix.basename(directory)),
    "node-addon-api",
    "OpenSSL",
  ];
  for (const name of names) assert.match(notices, new RegExp(`^${name} - https://`, "m"));
});
