import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMacPermissions } from "../src/lib/mac-permission-check.ts";

test("requests the explicit macOS permission check once and preserves each boolean", async () => {
  for (const screen of [false, true]) {
    for (const input of [false, true]) {
      const calls: unknown[] = [];
      const result = await checkMacPermissions(async (...args) => {
        calls.push(args);
        return { screen, input };
      });
      assert.deepEqual(calls, [["host_state", { permissionCheck: true }]]);
      assert.deepEqual(result, { screen, input });
    }
  }
});

test("treats unsupported and malformed native replies as unknown", async () => {
  const invalid = [
    null,
    undefined,
    false,
    [true, false],
    { available: true, running: true, permissions: { screen: true, input: false } },
    { screen: true, input: false, code: "ok" },
    { screen: true, input: false, [Symbol("extra")]: true },
    { screen: true },
    { screen: true, input: "false" },
    { screen: "restartRequired", input: "denied" },
    { screen: "restart-required", input: true },
    { screen: true, input: true, restarted: true },
    Object.create({ screen: true }, { input: { value: false, enumerable: true } }),
    Object.defineProperty({ screen: true, input: false }, "extra", { value: true }),
  ];
  for (const value of invalid) {
    assert.equal(await checkMacPermissions(async () => value), null);
  }
});

test("rejects accessor properties without reading them", async () => {
  let reads = 0;
  const result = await checkMacPermissions(async () => ({
    get screen() {
      reads += 1;
      return true;
    },
    input: false,
  }));
  assert.equal(result, null);
  assert.equal(reads, 0);
});

test("treats invoke failure as unknown", async () => {
  assert.equal(await checkMacPermissions(async () => {
    throw new Error("native command unavailable");
  }), null);
});
