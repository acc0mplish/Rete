import assert from "node:assert/strict";
import { test } from "node:test";
import { macPermissionReadiness } from "../src/lib/macPermissionReadiness.ts";

test("evaluates the two preflights independently and applies viewing-only mode", () => {
  for (const screen of [false, true]) {
    for (const input of [false, true]) {
      for (const viewOnly of [false, true]) {
        assert.deepEqual(macPermissionReadiness({ screen, input }, viewOnly), {
          viewing: screen ? "passed" : "unknown",
          input: viewOnly ? "restricted" : input ? "passed" : "unknown",
        });
      }
    }
  }
});

test("an unavailable check establishes only the viewing-only restriction", () => {
  assert.deepEqual(macPermissionReadiness(null, false), { viewing: "unknown", input: "unknown" });
  assert.deepEqual(macPermissionReadiness(null, true), { viewing: "unknown", input: "restricted" });
});
