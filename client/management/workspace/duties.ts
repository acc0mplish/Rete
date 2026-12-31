import type { ManagementSession } from "../../src/components/management/contracts.ts";

// The production server contract (`/api/management/me`) has only `admin` and
// `viewer` members. Keep the three-duty vocabulary so a future roster duty can
// join without changing callers, but only derive duties the server supports.
export type WorkspaceDuty = "admin" | "roster" | "devices";

export const WORKSPACE_DUTY_LABELS: Readonly<Record<WorkspaceDuty, string>> = {
  admin: "조직 관리자",
  roster: "부서 관리자",
  devices: "기기 조회 담당자",
};

function adminRole(role: string): boolean {
  const normalized = role.trim().toLowerCase();
  return normalized === "admin" || normalized === "owner" || normalized === "manager";
}

/**
 * Derive the signed-in member's duty from the real `/api/management/me`
 * response. An administrator needs the organization permission; every other
 * member with client access is a device reader scoped by the server to their
 * allowed sites.
 */
export function workspaceDuty(session: ManagementSession): WorkspaceDuty | null {
  if (adminRole(session.principal.role) && session.permissions.organization) return "admin";
  if (session.permissions.clients) return "devices";
  return null;
}

/** Report control is an administrator-only mutation on the real server. */
export function canControlReports(session: ManagementSession): boolean {
  return workspaceDuty(session) === "admin";
}

/** Organization information is only exposed to administrators. */
export function canViewOrganization(session: ManagementSession): boolean {
  return workspaceDuty(session) === "admin";
}

/** Employees may read only the devices the server scopes to their sites. */
export function canViewAssignedDevices(session: ManagementSession): boolean {
  return session.permissions.clients && workspaceDuty(session) !== null;
}

export function dutyLabel(duty: WorkspaceDuty): string {
  return WORKSPACE_DUTY_LABELS[duty];
}
