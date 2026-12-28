import assert from "node:assert/strict";
import { test } from "node:test";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";
import { rolloutProgress, type RolloutProgress } from "../../src/components/management/rolloutProgress.ts";

const row: FollowupRow = {
  id: "device-1", generation: 1, os: "macos", arch: "arm64", target: "999999999999999999.0.0",
  stage: 0, before: "1.2.3", after: "1.2.4", receivedAt: "2026-12-27T00:31:00.000Z", outcome: "below",
};

test("classifies only reports below target", () => {
  for (const outcome of ["met", "waiting", "unverified", "changed"] as const) {
    assert.equal(rolloutProgress({ ...row, outcome }), null, outcome);
  }
});

test("compares valid versions by SemVer precedence", () => {
  const cases: [string, string, RolloutProgress][] = [
    ["1.10.0", "1.9.9", "lower"],
    ["1.2.3", "1.2.3", "same"],
    ["1.2.3+old.01", "1.2.3+new.02", "same"],
    ["1.2.3", "1.2.4", "higher"],
    ["9007199254740992.0.0", "9007199254740993.0.0", "higher"],
    ["99999999999999999.0.0", "100000000000000000.0.0", "higher"],
    ["1.2.3", "1.2.3-rc.1", "lower"],
    ["1.2.3-rc.1", "1.2.3", "higher"],
    ["1.2.3-alpha", "1.2.3-alpha.1", "higher"],
    ["1.2.3-beta.9", "1.2.3-beta.10", "higher"],
    ["1.2.3-9007199254740993", "1.2.3-9007199254740992", "lower"],
    ["1.2.3-99", "1.2.3-A", "higher"],
    ["1.2.3-a", "1.2.3-A", "lower"],
    ["1.2.3-rc.1+old", "1.2.3-rc.1+new", "same"],
  ];
  for (const [before, after, expected] of cases) {
    assert.equal(rolloutProgress({ ...row, before, after }), expected, `${before} to ${after}`);
  }
});

test("returns unknown for missing or invalid versions on either side", () => {
  assert.equal(rolloutProgress({ ...row, after: null }), "unknown");
  for (const invalid of ["", "1.2", "01.2.3", "1.2.3-01", "1.2.3+", "1.2.3+" + "a".repeat(123)]) {
    assert.equal(rolloutProgress({ ...row, before: invalid }), "unknown", invalid);
    assert.equal(rolloutProgress({ ...row, after: invalid }), "unknown", invalid);
  }
});
