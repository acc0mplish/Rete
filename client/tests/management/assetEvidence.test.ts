import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterSnapshot, eventOptions, matchesAssetEvidence, reportOptions,
  type EventOption, type ReportOption,
} from "../../src/components/management/assetEvidence.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

const asOf = "2026-01-02T00:00:00.000Z";
const before = "2026-01-01T23:59:59.999Z";
const after = "2026-01-02T00:00:00.001Z";
const planned = { kind: "planned", siteId: "fixture-site", name: "Fixture asset" } satisfies AssetRecord;
const active: Extract<AssetRecord, { kind: "active" }> = {
  ...planned, kind: "active", generation: 2, event: "registered", recordedAt: before,
  lastReportAt: null, suspended: false, collectionOutage: false,
};
const retired: AssetRecord = { kind: "retired", siteId: planned.siteId, generation: 2, retiredAt: after };

test("exposes the asset event and report options in display order", () => {
  assert.deepEqual(eventOptions, [
    "all", "registered", "baseline", "moved", "replaced", "reactivated", "retired", "planned", "missing",
  ]);
  assert.deepEqual(reportOptions, ["all", "received", "none", "suspended", "outage", "future"]);
});

test("compares UTC timestamps strictly across the snapshot boundary", async (t) => {
  const cases = [
    [before, false],
    [asOf, false],
    ["2026-01-02T00:00:00Z", false],
    [after, true],
  ] as const;

  for (const [value, expected] of cases) {
    await t.test(value, () => assert.equal(afterSnapshot(value, asOf), expected));
  }
});

test("intersects the event and report filters for each asset record", async (t) => {
  const cases: readonly {
    name: string;
    record: AssetRecord | null;
    event: Exclude<EventOption, "all">;
    reports: readonly Exclude<ReportOption, "all">[];
  }[] = [
    { name: "registered without receipts", record: active, event: "registered", reports: ["none"] },
    {
      name: "baseline received before the snapshot",
      record: { ...active, event: "baseline", lastReportAt: before },
      event: "baseline", reports: ["received"],
    },
    {
      name: "moved and suspended with a receipt at the snapshot",
      record: { ...active, event: "moved", lastReportAt: asOf, suspended: true },
      event: "moved", reports: ["received", "suspended"],
    },
    {
      name: "replaced with a future receipt during suspension and outage",
      record: { ...active, event: "replaced", lastReportAt: after, suspended: true, collectionOutage: true },
      event: "replaced", reports: ["received", "suspended", "outage", "future"],
    },
    {
      name: "reactivated during an outage with a future event and no receipt",
      record: { ...active, event: "reactivated", recordedAt: after, collectionOutage: true },
      event: "reactivated", reports: ["none", "outage"],
    },
    { name: "retired", record: retired, event: "retired", reports: [] },
    { name: "planned", record: planned, event: "planned", reports: [] },
    { name: "missing", record: null, event: "missing", reports: [] },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, () => {
      const matchingEvents: readonly EventOption[] = ["all", fixture.event];
      const matchingReports: readonly ReportOption[] = ["all", ...fixture.reports];
      const actual: [EventOption, ReportOption][] = [];
      for (const event of eventOptions) {
        for (const report of reportOptions) {
          if (matchesAssetEvidence(fixture.record, asOf, event, report)) {
            actual.push([event, report]);
          }
        }
      }
      const expected = matchingEvents.flatMap((event) => matchingReports.map((report) => [event, report]));
      assert.deepEqual(actual, expected);
    });
  }
});
