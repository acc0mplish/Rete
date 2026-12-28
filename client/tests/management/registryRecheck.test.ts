import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AssetLookup, AssetRecord, Inventory, ManagementSession, OnboardingItem,
} from "../../src/components/management/contracts.ts";
import {
  canRecheckRegistry, compareRegistry,
} from "../../src/components/management/registryRecheck.ts";

const asOf = "2026-12-28T00:00:00Z";
const siteId = " synthetic-site ";
const otherSiteId = "other-synthetic-site";
const session: ManagementSession = {
  organization: { id: "synthetic-org", label: "Synthetic organization" },
  principal: { id: "synthetic-admin", label: "Synthetic administrator", role: "admin" },
  permissions: { clients: true, organization: true },
  scopeRevision: "synthetic-revision",
  syncedAt: asOf,
  scope: {
    sites: [siteId, otherSiteId, " "].map(id => ({ id, label: id })),
    groups: [],
    os: [],
  },
};
const inventory: Pick<Inventory, "getAssetLookup"> = {
  getAssetLookup: async () => assert.fail("eligibility must not perform a lookup"),
};
const planned: OnboardingItem = {
  id: "Synthetic-Asset_1", siteId, name: "Snapshot name",
  stage: "planned", generation: null, collectionOutage: false,
};
const awaiting: OnboardingItem = { ...planned, stage: "awaiting", generation: 1 };
const suspended: OnboardingItem = { ...awaiting, stage: "suspended" };
const active = {
  kind: "active", siteId, name: "Current name", generation: 1, lastReportAt: null,
  suspended: false, collectionOutage: true, event: "baseline", recordedAt: asOf,
} satisfies AssetRecord;

function lookup(record: AssetRecord | null): AssetLookup {
  return { id: planned.id, scopeRevision: session.scopeRevision, asOf, record };
}

test("registry recheck requires lookup support and organization administrator permission", () => {
  for (const row of [planned, awaiting, suspended]) {
    assert.equal(canRecheckRegistry(inventory, session, row), true, row.stage);
  }
  assert.equal(canRecheckRegistry({}, session, planned), false);
  assert.equal(canRecheckRegistry(inventory, {
    ...session, principal: { ...session.principal, role: "viewer" },
  }, planned), false);
  assert.equal(canRecheckRegistry(inventory, {
    ...session, permissions: { ...session.permissions, organization: false },
  }, planned), false);
});

test("registry recheck requires an eligible ID and an exact nonblank scoped site", () => {
  for (const id of ["", "bad id", "bad/id"]) {
    assert.equal(canRecheckRegistry(inventory, session, { ...planned, id }), false, id);
  }
  for (const site of ["", " ", siteId.trim()]) {
    assert.equal(canRecheckRegistry(inventory, session, { ...planned, siteId: site }), false, JSON.stringify(site));
  }
});

test("registry comparison rejects mismatched response identity even within the permitted scope", () => {
  assert.equal(compareRegistry(planned, { ...lookup(null), id: planned.id.toLowerCase() }), "invalid");
  for (const site of [otherSiteId, siteId.trim()]) {
    assert.equal(compareRegistry(awaiting, lookup({ ...active, siteId: site })), "invalid", site);
  }
});

test("invalid snapshot stage and generation combinations fail eligibility and comparison", () => {
  const invalidRows: OnboardingItem[] = [
    { ...planned, generation: 1 },
    ...[awaiting, suspended].flatMap(row =>
      [null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...row, generation })),
    ),
  ];
  for (const row of invalidRows) {
    const label = `${row.stage}/${row.generation}`;
    assert.equal(canRecheckRegistry(inventory, session, row), false, label);
    assert.equal(compareRegistry(row, lookup(null)), "invalid", label);
  }
});

test("registry comparison distinguishes snapshot stage and generation from current registration", () => {
  const currentRecords = [
    { label: "no record", record: null, expected: ["unknown", "unknown", "unknown"] },
    { label: "planned", record: { kind: "planned", siteId, name: "Current name" }, expected: ["same", "changed", "changed"] },
    { label: "first report pending", record: active, expected: ["changed", "same", "changed"] },
    { label: "reported", record: { ...active, lastReportAt: asOf }, expected: ["changed", "changed", "changed"] },
    { label: "suspended before first report", record: { ...active, suspended: true }, expected: ["changed", "changed", "same"] },
    { label: "suspended after first report", record: { ...active, suspended: true, lastReportAt: asOf }, expected: ["changed", "changed", "same"] },
    { label: "replacement awaiting report", record: { ...active, generation: 2 }, expected: ["changed", "changed", "changed"] },
    { label: "suspended replacement", record: { ...active, generation: 2, suspended: true }, expected: ["changed", "changed", "changed"] },
    { label: "retired", record: { kind: "retired", siteId, generation: 1, retiredAt: asOf }, expected: ["changed", "changed", "changed"] },
  ] as const satisfies readonly {
    label: string;
    record: AssetRecord | null;
    expected: readonly [string, string, string];
  }[];

  for (const { label, record, expected } of currentRecords) {
    assert.deepEqual(
      [planned, awaiting, suspended].map(row => compareRegistry(row, lookup(record))),
      expected,
      label,
    );
  }
});
