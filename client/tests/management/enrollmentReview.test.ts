import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentReview, ManagementSession, OnboardingItem } from "../../src/components/management/contracts.ts";
import {
  canReviewEnrollment, enrollmentReviewCommand, matchesEnrollmentReview,
} from "../../src/components/management/useOnboardingQueue.ts";

const pending: EnrollmentReview = {
  id: "planned-1", organizationId: "테스트 조직", siteId: "서울 사업장",
  revision: "1".repeat(64), spkiSha256: "a".repeat(64), state: "pending", actor: null, changedAt: null,
};
const row: OnboardingItem = {
  id: pending.id, siteId: pending.siteId, name: "설치 자산", stage: "planned",
  generation: null, collectionOutage: false,
};
const session: ManagementSession = {
  organization: { id: pending.organizationId, label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { clients: false, organization: true },
  scopeRevision: "current",
  scope: { sites: [{ id: row.siteId, label: "서울" }], groups: [], os: [] },
  syncedAt: "2026-12-27T00:00:00.000Z",
  enrollmentReviewSupported: true,
};
const inventory = { enrollmentReview: async () => assert.fail("eligibility must not fetch") };

test("only supported organization administrators can open a scoped planned asset review", () => {
  assert.ok(canReviewEnrollment(inventory, session, row));
  assert.equal(canReviewEnrollment({}, session, row), false);
  assert.equal(canReviewEnrollment(inventory, { ...session, enrollmentReviewSupported: undefined }, row), false);
  assert.equal(canReviewEnrollment(inventory, {
    ...session, principal: { ...session.principal, role: "viewer" },
  }, row), false);
  assert.equal(canReviewEnrollment(inventory, {
    ...session, permissions: { clients: true, organization: false },
  }, row), false);
  assert.equal(canReviewEnrollment(inventory, session, { ...row, stage: "awaiting", generation: 1 }), false);
  assert.equal(canReviewEnrollment(inventory, session, { ...row, siteId: "other" }), false);
});

test("approval requires exact independent input and revocation requires confirmation", () => {
  const { revision, spkiSha256 } = pending;
  for (const input of ["", spkiSha256.toUpperCase(), spkiSha256 + " ", spkiSha256 + "\n", "b".repeat(64)]) {
    assert.equal(enrollmentReviewCommand(pending, "approve", input, false), null);
  }
  assert.deepEqual(enrollmentReviewCommand(pending, "approve", spkiSha256, false), {
    action: "approve", revision, spkiSha256,
  });
  assert.equal(enrollmentReviewCommand(pending, "revoke", "", true), null);
  const approved = { ...pending, state: "approved" } as const;
  assert.equal(enrollmentReviewCommand(approved, "revoke", "", false), null);
  assert.deepEqual(enrollmentReviewCommand(approved, "revoke", "", true), {
    action: "revoke", revision, spkiSha256,
  });
  const revoked = { ...pending, state: "revoked" } as const;
  assert.equal(enrollmentReviewCommand(revoked, "approve", spkiSha256, false), null);
  assert.equal(enrollmentReviewCommand(revoked, "revoke", "", true), null);
});

test("rejects other bindings and unconfirmed mutation responses", () => {
  const check = (review: EnrollmentReview, mutation = false) => matchesEnrollmentReview(
    review, session.organization.id, row,
    mutation ? { action: "approve", revision: pending.revision, spkiSha256: pending.spkiSha256 } : null,
    session.principal.id,
  );
  assert.ok(check(pending));
  for (const invalid of [
    { ...pending, id: "other" }, { ...pending, siteId: "other" },
    { ...pending, organizationId: "other" },
  ]) assert.equal(check(invalid), false);

  const approved = {
    ...pending, state: "approved", actor: session.principal.id,
    changedAt: session.syncedAt, revision: "2".repeat(64),
  } as const;
  assert.ok(check(approved, true));
  for (const invalid of [
    pending, { ...approved, actor: "other" }, { ...approved, revision: pending.revision },
    { ...approved, spkiSha256: "b".repeat(64) },
  ]) assert.equal(check(invalid, true), false);
});
