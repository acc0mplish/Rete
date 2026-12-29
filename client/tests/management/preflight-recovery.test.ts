import assert from "node:assert/strict";
import { test } from "node:test";
import { preflightRecovery } from "../../management/preflightRecovery.ts";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";

const asOf = "2026-12-27T00:30:00.000Z";
const refreshedAt = "2026-12-27T00:31:00.000Z";

function device(id: string, receivedAt: string) {
  return {
    id, generation: 1, os: "macos", status: "enough",
    preflight: { arch: "arm64", space: "enough", requiredMiB: 256, receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  } satisfies BulkPreflightItem;
}

test("mixed devices show recovered, regressed, and still excluded statuses with current ordered actions", () => {
  const initial = device("recovered", asOf);
  const regressed = device("regressed", refreshedAt);
  const waiting = device("waiting", refreshedAt);
  const original: BulkPreflightPage = {
    asOf, scopeRevision: "scope-1", items: [
      { ...initial, status: "insufficient", preflight: { ...initial.preflight, space: "insufficient" } },
      device("regressed", asOf),
      { ...device("waiting", asOf), status: "missing", preflight: null },
    ],
  };
  const current: BulkPreflightPage = {
    ...original, asOf: refreshedAt, items: [
      device("recovered", refreshedAt),
      { ...regressed, status: "insufficient", preflight: { ...regressed.preflight, space: "insufficient", input: "denied" } },
      { ...waiting, preflight: { ...waiting.preflight, arch: "other" } },
    ],
  };
  const snapshot = structuredClone({ original, current });
  assert.deepEqual(preflightRecovery(original, current), [
    { id: "recovered", generation: 1, kind: "checked", os: "macos", reason: null, actions: [] },
    { id: "regressed", generation: 1, kind: "checked", os: "macos", reason: "insufficient", actions: ["space", "macos"] },
    { id: "waiting", generation: 1, kind: "checked", os: "macos", reason: "architecture", actions: ["architecture"] },
  ]);
  assert.deepEqual({ original, current }, snapshot);
});

test("replacement and missing devices expose no current status or actions", () => {
  const original: BulkPreflightPage = {
    asOf, scopeRevision: "scope-1", items: [device("replaced", asOf), device("missing", asOf)],
  };
  const current = { ...original, asOf: refreshedAt, items: [{ ...device("replaced", refreshedAt), generation: 2 }] };
  assert.deepEqual(preflightRecovery(original, current), [
    { id: "replaced", generation: 1, kind: "unverified" },
    { id: "missing", generation: 1, kind: "unverified" },
  ]);
});

test("only valid, fresh reports at least as recent as the same registration can recover", () => {
  const initial = device("pc1", asOf);
  const original: BulkPreflightPage = {
    asOf, scopeRevision: "scope-1", items: [
      { ...initial, preflight: { ...initial.preflight, screen: "denied" } },
      device("pc2", asOf),
    ],
  };
  const next = device("pc1", refreshedAt);
  const expired = device("pc1", "2026-12-27T00:27:59.999Z");
  const invalid: BulkPreflightItem[] = [
    device("pc1", "2026-12-27T00:29:59.999Z"),
    device("pc1", "2026-12-27T00:31:00Z"),
    device("pc1", "2026-12-27T00:31:00.001Z"),
    expired, { ...expired, status: "stale", preflight: null },
    { ...next, preflight: null },
    { ...next, preflight: { ...next.preflight, requiredMiB: 0 } },
    { ...next, versionEvidence: initial.versionEvidence },
    { ...next, versionEvidence: { ...next.versionEvidence, state: "met" } },
  ];
  for (const item of invalid) {
    const current = { ...original, asOf: refreshedAt, items: [item, device("pc2", refreshedAt)] };
    assert.deepEqual(preflightRecovery(original, current), [
      { id: "pc1", generation: 1, kind: "unverified" },
      { id: "pc2", generation: 1, kind: "checked", os: "macos", reason: null, actions: [] },
    ]);
  }
  for (const time of ["invalid", "2026-12-27T00:29:59.999Z"]) {
    assert.equal(preflightRecovery(original, { ...original, asOf: time })[0].kind, "unverified");
  }
});

test("receipt history survives missing and invalid evidence and isolates scope and generation", () => {
  const history = new Map();
  const original = { asOf, scopeRevision: "scope-1", items: [device("pc", asOf)] };
  const latest = "2026-12-27T00:32:00.000Z";
  const next = "2026-12-27T00:33:00.000Z";
  const check = (item: BulkPreflightItem, baseline = original) =>
    preflightRecovery(baseline, { ...baseline, asOf: next, items: [item] }, history)[0];
  const report = device("pc", latest);
  const denied = { ...report, preflight: { ...report.preflight, input: "denied" as const } };
  assert.equal(check(denied).kind, "checked");
  assert.equal(check(denied).kind, "checked");
  assert.equal(check(report).kind, "unverified");
  assert.equal(check({ ...report, versionEvidence: device("pc", next).versionEvidence }).kind, "unverified");
  check({ ...report, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", state: "unknown", version: null, target: null, receivedAt: null } });
  const older = device("pc", refreshedAt);
  assert.equal(check(older).kind, "unverified");
  assert.equal(check(older, { ...original, scopeRevision: "scope-2" }).kind, "checked");
  assert.equal(check(device("pc", next)).kind, "checked");
  assert.equal(check({ ...older, generation: 2 }).kind, "unverified");
  assert.equal(check(device("pc", next)).kind, "unverified");
  assert.equal(check({ ...older, generation: 2 }, {
    ...original, items: [{ ...original.items[0], generation: 2 }],
  }).kind, "checked");
});
