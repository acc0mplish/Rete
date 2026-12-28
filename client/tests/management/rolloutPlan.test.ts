import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";
import { rolloutPlan } from "../../src/components/management/rolloutPlan.ts";

const asOf = "2026-12-27T00:30:00.123Z";
const receivedAt = "2026-12-27T00:27:00.123Z";

function candidate(index: number) {
  return {
    id: `device-${index}`, generation: index + 1, os: "macos", status: "enough",
    preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  } satisfies BulkPreflightItem;
}

function page(items: readonly BulkPreflightItem[]): BulkPreflightPage {
  return { scopeRevision: "scope-1", asOf, items };
}

test("caps stages at 5, 20 and 40, omits empty stages, and preserves every device and generation", () => {
  const boundaries: [number, number[]][] = [
    [1, [1]], [5, [5]], [6, [5, 1]], [25, [5, 20]], [26, [5, 20, 1]],
    [65, [5, 20, 40]], [66, [5, 20, 40, 1]], [100, [5, 20, 40, 35]],
    [101, [5, 20, 40, 36]], [120, [5, 20, 40, 55]],
  ];
  for (const [count, sizes] of boundaries) {
    const items = Array.from({ length: count }, (_, index) => candidate(index));
    const plan = rolloutPlan(page(items));
    assert.ok(plan);
    assert.equal(plan.asOf, asOf);
    assert.equal(plan.total, count);
    assert.deepEqual(plan.excluded, []);
    assert.equal(plan.groups.length, 1);
    const { stages } = plan.groups[0];
    assert.deepEqual(stages.map(stage => stage.length), sizes);
    assert.deepEqual(stages.flat(), items.map(({ id, generation }, index) => ({
      id, generation, index, version: "1.0.0",
    })));
  }
  assert.equal(rolloutPlan(page([])), null);
  assert.equal(rolloutPlan(page(Array.from({ length: 121 }, (_, index) => candidate(index)))), null);
});

test("groups by OS, report architecture and target in first-seen order, keeping original indexes", () => {
  const mac = candidate(0);
  const never: BulkPreflightItem = {
    id: "new", generation: 7, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null },
  };
  const windows: BulkPreflightItem = {
    ...candidate(2), os: "windows",
    preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt,
      install: "system", service: "running", tray: "running", session: "active" },
  };
  const otherArch = candidate(3);
  const otherTarget = candidate(5);
  const met = candidate(6);
  const plan = rolloutPlan(page([
    mac, never, windows, { ...otherArch, preflight: { ...otherArch.preflight, arch: "x64" } },
    candidate(4), { ...otherTarget, versionEvidence: { ...otherTarget.versionEvidence, target: "3.0.0" } },
    { ...met, versionEvidence: { ...met.versionEvidence, version: "2.0.0", state: "met" } },
  ]));
  assert.ok(plan);
  assert.deepEqual(plan.groups.map(({ os, arch, target, stages }) => [
    os, arch, target, stages.flat().map(({ index }) => index),
  ]), [
    ["macos", "arm64", "2.0.0", [0, 4]],
    ["windows", "arm64", "2.0.0", [2]],
    ["macos", "x64", "2.0.0", [3]],
    ["macos", "arm64", "3.0.0", [5]],
  ]);
  assert.deepEqual(plan.excluded, [
    { id: "new", generation: 7, reason: "never", index: 1 },
    { id: "device-6", generation: 7, reason: "met", index: 6 },
  ]);
  assert.deepEqual(rolloutPlan(page([never])), {
    asOf, total: 1, groups: [], excluded: [{ id: "new", generation: 7, reason: "never", index: 0 }],
  });
});

test("rejects the entire page for invalid or duplicated rows and noncanonical asOf", () => {
  const good = candidate(0);
  const { versionEvidence, ...withoutVersion } = candidate(1);
  const preflight = candidate(1).preflight;
  const row = { ...withoutVersion, versionEvidence };
  const malformed: BulkPreflightItem[] = [
    good,
    { ...row, id: "bad id" },
    { ...row, generation: 0 },
    { ...row, generation: Number.MAX_SAFE_INTEGER + 1 },
    withoutVersion,
    { ...row, os: "windows" },
    { ...row, status: "unknown" },
    { ...row, versionEvidence: { ...versionEvidence, state: "met" } },
    { ...row, versionEvidence: { ...versionEvidence, receivedAt: asOf } },
  ];
  for (const item of malformed) assert.equal(rolloutPlan(page([good, item])), null);
  for (const timestamp of ["2026-12-27T00:27:00.122Z", "2026-12-27T00:30:00.124Z"]) {
    assert.equal(rolloutPlan(page([good, {
      ...row,
      preflight: { ...preflight, receivedAt: timestamp },
      versionEvidence: { ...versionEvidence, receivedAt: timestamp },
    }])), null);
  }
  assert.equal(rolloutPlan({ ...page([good]), asOf: "2026-12-27T00:30:00Z" }), null);
  assert.equal(rolloutPlan({ ...page([good]), asOf: "2026-02-30T00:30:00.123Z" }), null);
});

test("copies candidate, group and exclusion values away from the input", () => {
  const item = candidate(0);
  const excluded = candidate(1);
  const excludedItem = { ...excluded, preflight: { ...excluded.preflight, arch: "other" } } satisfies BulkPreflightItem;
  const items = [item, excludedItem];
  const plan = rolloutPlan(page(items));
  item.generation = 99;
  item.versionEvidence.version = "4.0.0";
  item.versionEvidence.target = "5.0.0";
  excludedItem.id = "changed";
  items.reverse();
  assert.deepEqual(plan, {
    asOf, total: 2,
    excluded: [{ id: "device-1", generation: 2, reason: "architecture", index: 1 }],
    groups: [{ os: "macos", arch: "arm64", target: "2.0.0", stages: [[
      { id: "device-0", generation: 1, version: "1.0.0", index: 0 },
    ]] }],
  });
});
