import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagementSession, OnboardingItem } from "../../src/components/management/contracts.ts";
import { canReadPlannedAudit } from "../../src/components/management/plannedAuditAccess.ts";
import type { EnrollmentAuditReader } from "../../src/components/management/useEnrollmentAudit.ts";

const site = { id: "site-1", label: "합성 사업장" };
const session: ManagementSession = {
  organization: { id: "org-1", label: "합성 조직" },
  principal: { id: "admin-1", label: "합성 관리자", role: "admin" },
  permissions: { clients: true, organization: true },
  enrollmentAuditSupported: true,
  scopeRevision: "revision-1",
  scope: { sites: [site], groups: [], os: [] },
  syncedAt: "2026-01-01T00:00:00Z",
};
const planned: OnboardingItem = {
  id: "Planned_123-test",
  name: "합성 기기",
  siteId: site.id,
  stage: "planned",
  generation: null,
  collectionOutage: false,
};
const inventory: EnrollmentAuditReader = {
  listEnrollmentAudit: async () => assert.fail("Eligibility must not read audit history"),
};

test("planned audit allows an in-scope planned row without a candidate", () => {
  assert.equal(canReadPlannedAudit(inventory, session, planned), true);
});

test("planned audit requires organization administrator access", () => {
  const viewer: ManagementSession = {
    ...session,
    principal: { ...session.principal, role: "viewer" },
  };
  const clientsOnly: ManagementSession = {
    ...session,
    permissions: { clients: true, organization: false },
  };
  assert.equal(canReadPlannedAudit(inventory, viewer, planned), false);
  assert.equal(canReadPlannedAudit(inventory, clientsOnly, planned), false);
});

test("planned audit requires advertised support and a reader", () => {
  const { enrollmentAuditSupported, ...legacySession } = session;
  assert.equal(enrollmentAuditSupported, true);
  assert.equal(canReadPlannedAudit(inventory, legacySession, planned), false);
  assert.equal(canReadPlannedAudit({}, session, planned), false);
});

test("planned audit requires an exact, nonempty site match", () => {
  for (const siteId of ["site-2", "Site-1", " site-1", "site-1 "]) {
    assert.equal(canReadPlannedAudit(inventory, session, { ...planned, siteId }), false, JSON.stringify(siteId));
  }
  const emptySiteSession: ManagementSession = {
    ...session,
    scope: { ...session.scope, sites: [{ ...site, id: "" }] },
  };
  assert.equal(canReadPlannedAudit(inventory, emptySiteSession, { ...planned, siteId: "" }), false);
});

test("planned audit gates stage and generation independently for each row", () => {
  const rows: readonly OnboardingItem[] = [
    { ...planned, stage: "awaiting" },
    planned,
    { ...planned, stage: "suspended" },
    { ...planned, generation: 1 },
    { ...planned, generation: 0 },
  ];
  assert.deepEqual(rows.map(row => canReadPlannedAudit(inventory, session, row)), [
    false, true, false, false, false,
  ]);
});

test("planned audit enforces device ID length and character boundaries", () => {
  for (const id of ["a", "A".repeat(64)]) {
    assert.equal(canReadPlannedAudit(inventory, session, { ...planned, id }), true, JSON.stringify(id));
  }
  for (const id of ["", "a".repeat(65), "device/1", "device.1", " device-1", "device-1 ", "기기-1"]) {
    assert.equal(canReadPlannedAudit(inventory, session, { ...planned, id }), false, JSON.stringify(id));
  }
});
