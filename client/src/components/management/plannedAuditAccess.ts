import type { ManagementSession, OnboardingItem } from "./contracts.ts";
import type { EnrollmentAuditReader } from "./useEnrollmentAudit.ts";

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function canReadPlannedAudit(
  inventory: EnrollmentAuditReader,
  session: ManagementSession,
  row: OnboardingItem,
): boolean {
  return session.principal.role === "admin" &&
    session.permissions.organization &&
    session.enrollmentAuditSupported === true &&
    typeof inventory.listEnrollmentAudit === "function" &&
    row.stage === "planned" &&
    row.generation === null &&
    DEVICE_ID.test(row.id) &&
    row.siteId.trim().length > 0 &&
    session.scope.sites.some(site => site.id === row.siteId);
}
