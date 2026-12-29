import assert from "node:assert/strict";
import { test } from "node:test";
import { originalReadiness, preflightRecovery, type RecoveryHistory } from "../../management/preflightRecovery.ts";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";

function page(minute: number, space: "enough" | "insufficient" = "enough", generation = 1): BulkPreflightPage {
  const receivedAt = `2026-12-27T00:0${minute}:00.000Z`;
  return {
    asOf: receivedAt, scopeRevision: "scope", items: [{
      id: "pilot", generation, os: "macos", status: space,
      preflight: { arch: "arm64", requiredMiB: 256, space, receivedAt, screen: "granted", input: "granted" },
      versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
    }],
  };
}

test("a conflict invalidates both variants until a later receipt, including at baseline", () => {
  const original = page(0);
  const history: RecoveryHistory = new Map();
  const read = (current: BulkPreflightPage) => preflightRecovery(original, current, history)[0];
  const rejected = { id: "pilot", generation: 1, kind: "unverified" };
  for (const minute of [0, 2]) {
    const accepted = page(minute);
    assert.equal(read(accepted).kind, "checked");
    assert.deepEqual(read(page(minute, "insufficient")), rejected);
    assert.deepEqual(read(accepted), rejected);
  }
  assert.deepEqual(read(page(1)), rejected);
  assert.equal(read(page(3)).kind, "checked");
  assert.deepEqual(read(page(4, "enough", 2)), rejected);
  assert.deepEqual(read(page(5)), rejected);
  assert.equal(preflightRecovery(original, page(5), new Map())[0].kind, "checked");
});

test("older missing evidence, stale reports and absent rows revoke the latest actions until a fresh receipt", () => {
  const original = page(0);
  const accepted = page(2, "insufficient");
  const older = page(1).items[0];
  const observations: BulkPreflightPage[] = [
    { ...page(3), items: [{ ...older, status: "missing", preflight: null }] },
    { ...page(5), items: [{ ...older, status: "stale", preflight: null }] },
    { ...page(3), items: [] },
  ];
  for (const observation of observations) {
    const history: RecoveryHistory = new Map();
    const read = (current: BulkPreflightPage) => preflightRecovery(original, current, history)[0];
    const first = read(accepted);
    assert.ok(first.kind === "checked" && first.actions.includes("space"));
    const rejected = { id: "pilot", generation: 1, kind: "unverified" };
    assert.deepEqual(read(observation), rejected);
    assert.deepEqual(read({ ...accepted, asOf: observation.asOf }), rejected);
    assert.deepEqual(read({ ...page(3), asOf: observation.asOf }), {
      id: "pilot", generation: 1, kind: "checked", os: "macos", reason: null, actions: [],
    });
  }
});

test("idle fallback preserves useful actions only while the original report remains valid", () => {
  const original = page(1, "insufficient");
  const missing = page(3);
  const absent: BulkPreflightPage = {
    ...missing, items: [{ ...missing.items[0], status: "missing", preflight: null }],
  };
  const partial: BulkPreflightPage = {
    ...missing, items: [{ ...missing.items[0], status: "unknown",
      preflight: { ...missing.items[0].preflight!, space: "unknown" } }],
  };
  for (const current of [page(1), absent, partial, page(3, "enough", 2)]) {
    const history: RecoveryHistory = new Map();
    const fallback = () => originalReadiness(original, history)[0];
    const initial = fallback();
    assert.ok(initial.kind === "checked" && initial.actions.includes("space"));
    assert.equal(history.size, 0);
    preflightRecovery(original, current, history);
    const snapshot = structuredClone(history);
    const rejected = { id: "pilot", generation: 1, kind: "unverified" };
    assert.deepEqual(fallback(), rejected);
    assert.deepEqual(history, snapshot);
    assert.deepEqual(preflightRecovery(original, original, history)[0], rejected);
    if (current === absent || current === partial) {
      assert.deepEqual(preflightRecovery(original, page(2, "insufficient"), history)[0], rejected);
      assert.deepEqual(preflightRecovery(original, page(3), history)[0], rejected);
      assert.equal(preflightRecovery(original, page(4), history)[0].kind, "checked");
    }
  }
});
