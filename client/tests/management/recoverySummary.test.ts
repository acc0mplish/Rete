import assert from "node:assert/strict";
import { test } from "node:test";
import type { GroupRecoveriesPage, GroupRecoveryItem } from "../../src/components/management/contracts.ts";
import { recoveryBreakdown, recoverySummary } from "../../src/components/management/recoverySummary.ts";

const firstAt = "2026-12-28T00:00:00.000Z";
const confirmedAt = "2026-12-28T00:00:45.000Z";

function recoveryItems(phase: GroupRecoveryItem["recovery"]["phase"], count: number): GroupRecoveryItem[] {
  const confirmation = phase === "confirmed" ? confirmedAt : null;
  return Array.from({ length: count }, (_, index) => ({
    id: `${phase}-${String(index).padStart(2, "0")}`,
    generation: 1,
    lastReportAt: confirmation ?? firstAt,
    recovery: { phase, previousAt: "2026-12-27T23:56:00.000Z", firstAt, confirmedAt: confirmation },
  }));
}

const page: GroupRecoveriesPage = {
  siteId: "site-a",
  groupId: "a".repeat(64),
  scopeRevision: "revision",
  asOf: "2026-12-28T00:01:00.000Z",
  from: "2026-12-27T00:01:00.000Z",
  phase: null,
  device: null,
  includeCollection: true,
  includeImpact: true,
  collectionOutage: null,
  counts: { observing: 0, confirmed: 19 },
  items: recoveryItems("confirmed", 19),
  impact: { total: 20, normal: 19, delayed: 1, longUnreported: 0, never: 0, suspended: 0, pending: 0 },
};

test("19 confirmed recoveries among 20 devices leave one currently delayed device", () => {
  assert.deepEqual(recoverySummary(page), {
    late: 1,
    never: 0,
    matching: 19,
    hidden: 0,
    targets: [{ status: "delayed", count: 1 }],
  });
});

test("current delayed and long-unreported counts exclude suspended and pending devices", () => {
  assert.deepEqual(recoverySummary({
    ...page,
    impact: { total: 39, normal: 19, delayed: 2, longUnreported: 3, never: 4, suspended: 5, pending: 6 },
  }), {
    late: 5,
    never: 4,
    matching: 19,
    hidden: 0,
    targets: [
      { status: "delayed", count: 2 },
      { status: "long-unreported", count: 3 },
      { status: "never-reported", count: 4 },
    ],
  });
});

test("suspended and pending devices alone produce no recovery targets", () => {
  assert.deepEqual(recoverySummary({
    ...page,
    counts: { observing: 0, confirmed: 0 },
    items: [],
    impact: { total: 2, normal: 0, delayed: 0, longUnreported: 0, never: 0, suspended: 1, pending: 1 },
  }), { late: 0, never: 0, matching: 0, hidden: 0, targets: [] });
});

test("the suspended device can resume normally while confirmed history remains independent", () => {
  const impact = { total: 20, normal: 19, delayed: 0, longUnreported: 0, never: 0, suspended: 1, pending: 0 };
  const expected = { late: 0, never: 0, matching: 19, hidden: 0, targets: [] };

  assert.deepEqual(recoverySummary({ ...page, impact }), expected);
  assert.deepEqual(recoverySummary({
    ...page,
    impact: { ...impact, normal: 20, suspended: 0 },
  }), expected);
});

test("the 20-row limit applies to the selected phase while current impact stays group-wide", () => {
  const observing = recoveryItems("observing", 22);
  const confirmed = recoveryItems("confirmed", 7);
  const cappedPage: GroupRecoveriesPage = {
    ...page,
    counts: { observing: 22, confirmed: 7 },
    items: observing.slice(0, 20),
    impact: { total: 31, normal: 29, delayed: 0, longUnreported: 2, never: 0, suspended: 0, pending: 0 },
  };
  const current = { late: 2, never: 0, targets: [{ status: "long-unreported", count: 2 }] };

  assert.deepEqual(recoverySummary(cappedPage), { ...current, matching: 29, hidden: 9 });
  assert.deepEqual(recoverySummary({ ...cappedPage, phase: "observing" }), {
    ...current, matching: 22, hidden: 2,
  });
  assert.deepEqual(recoverySummary({ ...cappedPage, phase: "confirmed", items: confirmed }), {
    ...current, matching: 7, hidden: 0,
  });
});

test("zero current impact and zero matching evidence yield an empty summary", () => {
  assert.deepEqual(recoverySummary({
    ...page,
    phase: "observing",
    items: [],
    impact: { total: 19, normal: 19, delayed: 0, longUnreported: 0, never: 0, suspended: 0, pending: 0 },
  }), { late: 0, never: 0, matching: 0, hidden: 0, targets: [] });
});

test("device reads, collection outages and pages without impact have no summary", () => {
  const { impact, includeImpact, ...withoutImpact } = page;
  assert.equal(recoverySummary({
    ...withoutImpact,
    device: page.items[0].id,
    counts: { observing: 0, confirmed: 1 },
    items: page.items.slice(0, 1),
  }), null);
  assert.equal(recoverySummary({
    ...page,
    collectionOutage: { lastConfirmedAt: null },
    counts: { observing: 0, confirmed: 0 },
    items: [],
    impact: null,
  }), null);
  assert.equal(recoverySummary(withoutImpact), null);
});

test("the recovery breakdown partitions currently normal devices by recovery evidence", () => {
  assert.deepEqual(recoveryBreakdown(page), {
    normal: 19, observing: 0, confirmed: 19, withoutEvidence: 0,
  });
  const counts = { observing: 0, confirmed: 0 };
  assert.deepEqual(recoveryBreakdown({ ...page, counts, items: [] }), {
    normal: 19, observing: 0, confirmed: 0, withoutEvidence: 19,
  });
  assert.deepEqual(recoveryBreakdown({
    ...page, counts, items: [], impact: { ...page.impact!, normal: 0, delayed: 20 },
  }), { normal: 0, observing: 0, confirmed: 0, withoutEvidence: 0 });
});

test("the recovery breakdown uses group counts across phase filters and the row limit", () => {
  const counts = { observing: 22, confirmed: 7 };
  const cappedPage = {
    ...page,
    counts,
    impact: { ...page.impact!, total: 33, normal: 32 },
    items: recoveryItems("observing", 20),
  };
  const expected = { normal: 32, observing: 22, confirmed: 7, withoutEvidence: 3 };

  assert.deepEqual(recoveryBreakdown(cappedPage), expected);
  assert.deepEqual(recoveryBreakdown({ ...cappedPage, phase: "observing" }), expected);
  assert.deepEqual(recoveryBreakdown({
    ...cappedPage, phase: "confirmed", items: recoveryItems("confirmed", 7),
  }), expected);
});

test("the recovery breakdown rejects negative counts and evidence exceeding normal impact", () => {
  for (const candidate of [
    { ...page, impact: { ...page.impact!, normal: -1 } },
    { ...page, counts: { observing: -1, confirmed: 19 } },
    { ...page, counts: { observing: 0, confirmed: -1 } },
    { ...page, counts: { observing: 1, confirmed: 19 } },
  ]) {
    assert.equal(recoveryBreakdown(candidate), null);
  }
});

test("the recovery breakdown is hidden for single devices, collection outages and missing impact", () => {
  const { impact, includeImpact, ...withoutImpact } = page;
  assert.equal(recoveryBreakdown({
    ...page, device: page.items[0].id, counts: { observing: 0, confirmed: 1 }, items: page.items.slice(0, 1),
  }), null);
  assert.equal(recoveryBreakdown({
    ...page, collectionOutage: { lastConfirmedAt: null }, counts: { observing: 0, confirmed: 0 }, items: [],
  }), null);
  assert.equal(recoveryBreakdown(withoutImpact), null);
  assert.equal(recoveryBreakdown({ ...page, impact: null }), null);
});
