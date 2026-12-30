import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMacPermissions } from "../src/lib/mac-permission-check.ts";
import { macPermissionDelta, type MacPermissionResult } from "../src/lib/macPermissionDelta.ts";
import { macPermissionReadiness } from "../src/lib/macPermissionReadiness.ts";

test("accepts denial only from the explicit local check and preserves both booleans", async () => {
  for (const input of [false, true]) {
    const denied = Object.freeze({ screen: false, input, screenDenied: true });
    const calls: unknown[] = [];
    assert.deepEqual(await checkMacPermissions(async (...args) => {
      calls.push(args);
      return denied;
    }), denied);
    assert.deepEqual(calls, [["host_state", { permissionCheck: true }]]);

    for (const screen of [false, true]) {
      const ordinary = { screen, input };
      const result = await checkMacPermissions(async () => ordinary);
      assert.deepEqual(result, ordinary);
      assert.equal(Object.hasOwn(result!, "screenDenied"), false);
    }
  }
});

test("rejects malformed, inherited, hidden, accessor and contradictory denial claims", async () => {
  const ordinary = { screen: false, input: true };
  const denied = { ...ordinary, screenDenied: true };
  let getterReads = 0;
  const malformed = [
    { ...ordinary, screenDenied: false },
    { ...ordinary, screenDenied: undefined },
    { ...ordinary, screenDenied: null },
    { ...ordinary, screenDenied: "true" },
    { ...ordinary, screenDenied: 1 },
    { ...denied, screen: true },
    { ...denied, input: "true" },
    { screen: false, screenDenied: true },
    { ...denied, extra: true },
    { ...denied, [Symbol("extra")]: true },
    Object.defineProperty({ ...denied }, "extra", { value: true }),
    Object.create({ screenDenied: true }, Object.getOwnPropertyDescriptors(ordinary)),
    Object.create({ screen: false }, Object.getOwnPropertyDescriptors({ input: true, screenDenied: true })),
    Object.defineProperty({ ...ordinary }, "screenDenied", { value: true }),
    {
      ...ordinary,
      get screenDenied() {
        getterReads += 1;
        return true;
      },
    },
  ];
  for (const value of malformed) {
    assert.equal(await checkMacPermissions(async () => value), null);
    const invalid = value as MacPermissionResult;
    assert.equal(macPermissionDelta(ordinary, invalid), null);
    assert.equal(macPermissionDelta(invalid, ordinary), null);
    assert.deepEqual(macPermissionReadiness(invalid, false), { viewing: "unknown", input: "unknown" });
    assert.equal(macPermissionReadiness(invalid, true).input, "restricted");
  }
  assert.equal(getterReads, 0);
});

test("denial changes viewing readiness while preserving view-only input restrictions", () => {
  for (const input of [false, true]) {
    const denied = { screen: false, input, screenDenied: true } as const;
    assert.deepEqual(macPermissionReadiness(denied, false), {
      viewing: "denied",
      input: input ? "passed" : "unknown",
    });
    assert.deepEqual(macPermissionReadiness(denied, true), { viewing: "denied", input: "restricted" });
  }
});

test("compares every viewing transition independently of input changes", () => {
  const unconfirmed = { screen: false };
  const denied = { screen: false, screenDenied: true } as const;
  const passed = { screen: true };
  const viewingTransitions = [
    [unconfirmed, unconfirmed, "same"],
    [unconfirmed, denied, "denied"],
    [unconfirmed, passed, "passed"],
    [denied, unconfirmed, "unknown"],
    [denied, denied, "same"],
    [denied, passed, "passed"],
    [passed, unconfirmed, "unknown"],
    [passed, denied, "denied"],
    [passed, passed, "same"],
  ] as const;
  const inputTransitions = [
    [false, false, "same"],
    [false, true, "passed"],
    [true, false, "unknown"],
    [true, true, "same"],
  ] as const;

  assert.equal(macPermissionDelta(null, { ...denied, input: true }), null);
  for (const [before, after, screen] of viewingTransitions) {
    for (const [previousInput, currentInput, input] of inputTransitions) {
      assert.deepEqual(macPermissionDelta(
        Object.freeze({ ...before, input: previousInput }),
        Object.freeze({ ...after, input: currentInput }),
      ), { screen, input });
    }
  }
});
