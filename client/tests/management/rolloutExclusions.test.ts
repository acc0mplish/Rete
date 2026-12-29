import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";
import { rolloutExclusions } from "../../src/components/management/rolloutExclusions.ts";

const baselineAt = "2026-12-27T00:30:00.000Z";
const followupAt = "2026-12-27T00:31:00.000Z";

function device(index: number, receivedAt: string, arch: "arm64" | "other" = "arm64") {
  return {
    id: `device-${index}`, generation: index + 1, os: "macos", status: "enough",
    preflight: { arch, space: "enough", requiredMiB: 256, receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  } satisfies BulkPreflightItem;
}

function page(items: readonly BulkPreflightItem[], asOf = baselineAt): BulkPreflightPage {
  return { scopeRevision: "scope-1", asOf, items };
}

function insufficient(index: number, receivedAt: string): BulkPreflightItem {
  const item = device(index, receivedAt);
  return { ...item, status: "insufficient", preflight: { ...item.preflight, space: "insufficient" } };
}

test("rechecks only the eight original exclusions in selection order across 120 devices", () => {
  const excluded = [0, 15, 30, 45, 60, 75, 90, 119];
  const original = page(Array.from({ length: 120 }, (_, index) =>
    device(index, baselineAt, excluded.includes(index) ? "other" : "arm64")));
  const current = page(original.items.map((_, index) => {
    switch (index) {
      case 0:
      case 90:
        return device(index, followupAt);
      case 15:
      case 119:
        return device(index, followupAt, "other");
      case 1:
      case 30:
      case 75:
        return insufficient(index, followupAt);
      case 45:
        return { ...insufficient(index, followupAt), generation: 146 };
      case 60:
        return { ...device(index, followupAt), generation: 161 };
      default:
        return device(index, followupAt);
    }
  }), followupAt);
  const snapshot = structuredClone({ original, current });

  assert.deepEqual(rolloutExclusions(original, current), [
    { id: "device-0", generation: 1, before: "architecture", after: null, kind: "candidate" },
    { id: "device-15", generation: 16, before: "architecture", after: "architecture", kind: "same" },
    { id: "device-30", generation: 31, before: "architecture", after: "insufficient", kind: "different" },
    { id: "device-45", generation: 46, before: "architecture", after: null, kind: "generation" },
    { id: "device-60", generation: 61, before: "architecture", after: null, kind: "generation" },
    { id: "device-75", generation: 76, before: "architecture", after: "insufficient", kind: "different" },
    { id: "device-90", generation: 91, before: "architecture", after: null, kind: "candidate" },
    { id: "device-119", generation: 120, before: "architecture", after: "architecture", kind: "same" },
  ]);
  assert.deepEqual({ original, current }, snapshot);
});

test("rejects invalid page pairs before projecting exclusions", () => {
  const first = device(0, baselineAt, "other");
  const second = device(1, baselineAt);
  const original = page([first, second]);
  const malformed: BulkPreflightItem = {
    ...first, versionEvidence: { ...first.versionEvidence, state: "met" },
  };
  const future: BulkPreflightItem = {
    ...first, status: "outage", preflight: null,
    versionEvidence: { ...first.versionEvidence, receivedAt: followupAt },
  };
  const invalid: [string, BulkPreflightPage, BulkPreflightPage][] = [
    ["scope changed", original, { ...original, scopeRevision: "scope-2" }],
    ["time reversed", original, page([
      device(0, "2026-12-27T00:29:59.999Z", "other"),
      device(1, "2026-12-27T00:29:59.999Z"),
    ], "2026-12-27T00:29:59.999Z")],
    ["selection shortened", original, page([first])],
    ["ID replaced", original, page([first, device(2, baselineAt)])],
    ["selection reordered", original, page([second, first])],
    ["duplicate current ID", original, page([first, first])],
    ["duplicate original ID", page([first, first]), page([first, first])],
    ["malformed current evidence", original, page([malformed, second])],
    ["malformed original evidence", page([malformed, second]), original],
    ["future current evidence", original, page([future, second])],
  ];
  for (const [label, before, after] of invalid) {
    assert.equal(rolloutExclusions(before, after), null, label);
  }
});

test("returns an empty list when only the current page has exclusions", () => {
  const original = page([device(0, baselineAt)]);
  const current = page([device(0, followupAt, "other")], followupAt);
  assert.deepEqual(rolloutExclusions(original, current), []);
});
