"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { declaredSurface, checkExports, checkClasses } = require("../../scripts/check-api-surface");

test("API symbols support overloads, static fields, generics and type-only declarations", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declarations-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "tsconfig.declarations.json"),
    JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, files: ["index.d.ts"] }),
  );
  fs.writeFileSync(
    path.join(root, "index.d.ts"),
    `
    export interface NotAtRuntime { prop: string; }
    export class Box<T> {
      static readonly count: number;
      constructor(value:T);
      get value(): T;
      open(a:string):void;
      open(a:number):void;
      readonly "some-field": (value: T) => void;
    }
    export namespace nonstandard {
      interface Options { ignored: boolean; }
      function use(
         input: Options,
      ): void;
    }
  `,
  );
  const result = await declaredSurface(root);
  assert.deepEqual([...result.exports].sort(), ["Box", "nonstandard"]);
  assert.deepEqual([...result.nonstandard], ["use"]);
  const box = result.classes.get("Box");
  assert.deepEqual([...box.staticMembers], ["count"]);
  assert.deepEqual([...box.instanceMembers].sort(), ["open", "some-field", "value"]);
  class Box {
    static count = 1;
    value = 42;
    open() {}
  }
  assert.throws(() => checkClasses(result.classes, { Box }, { Box: new Box() }), /some-field/);
  assert.throws(() => checkExports("example", new Set(), { extra: 42 }), /extra/);
  assert.throws(() => checkExports("example", new Set(["missing"]), {}), /missing/);
});
