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
if (args[0] === "pack") console.log(JSON.stringify([{ shasum: "local" }]));
else require("node:fs").appendFileSync(process.env.PUBLISH_LOG, JSON.stringify(args) + "\\n");
`;

test("packages are published to the registry that was checked", {
  skip: process.platform === "win32" && "the fake npm is a script with a shebang",
}, async (t) => {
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
  const manifest = (name) => JSON.stringify({ name, version: "1.2.3", optionalDependencies: {} });
  write("scripts/publish-npm.js", fs.readFileSync(script));
  write("bin/npm", FAKE_NPM, { mode: 0o755 });
  write("package.json", manifest("@webrtc-node/webrtc"));
  write("npm-packages/linux/package.json", manifest("@webrtc-node/webrtc-linux"));

  const log = path.join(root, "published.jsonl");
  const registry = `http://127.0.0.1:${server.address().port}`;
  await promisify(execFile)(
    process.execPath,
    [path.join(root, "scripts/publish-npm.js"), `--registry=${registry}`],
    {
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
        PUBLISH_LOG: log,
      },
    },
  );
  const published = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(requests.length, 2);
  assert.equal(published.length, 2);
  for (const args of published) {
    assert.equal(args[0], "publish");
    assert.ok(args.includes(`--registry=${registry}/`));
    // npm prefers the registry of the scope, if one is configured.
    assert.ok(args.includes(`--@webrtc-node:registry=${registry}/`));
  }
});
