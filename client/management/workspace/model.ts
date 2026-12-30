import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { organizationAccessMaxAge } from "../organizationAccess.ts";
import { readTeamSnapshot, type TeamSnapshot } from "../organizationTeam/model.ts";
import { inspectDeviceSnapshot, type DeviceCommand, type DeviceSnapshot } from "../scopedDevices/model.ts";

type Binding = Pick<ManagementSession, "scopeRevision"> & {
  organizationId: string;
  principalId: string;
};

export const initialDevices = { action: "list", query: "" } satisfies DeviceCommand;

function readBinding(value: unknown): Binding {
  if (!value || typeof value !== "object") throw { status: 409 };
  const organizationId: unknown = Object.getOwnPropertyDescriptor(value, "organizationId")?.value;
  const principalId: unknown = Object.getOwnPropertyDescriptor(value, "principalId")?.value;
  const scopeRevision: unknown = Object.getOwnPropertyDescriptor(value, "scopeRevision")?.value;
  if (organizationId !== "synthetic-org" || principalId !== "admin" ||
      typeof scopeRevision !== "string" || scopeRevision.length === 0 || scopeRevision.length > 128 ||
      /[^A-Za-z0-9_-]/.test(scopeRevision)) throw { status: 409 };
  return { organizationId, principalId, scopeRevision };
}

function fixtureSession(binding: Binding): ManagementSession {
  return {
    organization: { id: binding.organizationId, label: "합성 조직" },
    principal: { id: binding.principalId, label: "합성 관리자", role: "admin" },
    permissions: { organization: true, clients: true },
    scopeRevision: binding.scopeRevision,
    scope: {
      sites: [{ id: "s1", label: "합성 사업장" }],
      groups: [{ id: "group-1", siteId: "s1", label: "합성 그룹" }],
      os: [],
    },
    syncedAt: "",
  };
}

export function checkTeam(value: unknown, now: number, session = fixtureSession(readBinding(value))) {
  const snapshot = readTeamSnapshot(value, session, now);
  if (!snapshot) throw { status: 409 };
  if (now >= snapshot.directorySyncedAt + organizationAccessMaxAge) throw { status: 410 };
  return snapshot;
}

export function checkDevices(
  value: unknown, command: DeviceCommand, now: number, session = fixtureSession(readBinding(value)),
) {
  const result = inspectDeviceSnapshot(value, session, command, now);
  if (result.status !== "ready") throw { status: result.status === "expired" ? 410 : 409 };
  return result.snapshot;
}

export function bindWorkspace(teams: TeamSnapshot, devices: DeviceSnapshot, now: number): {
  session: ManagementSession;
  expiresAt: number;
} {
  if (teams.organizationId !== devices.organizationId || teams.principalId !== devices.principalId ||
      teams.scopeRevision !== devices.scopeRevision) throw { status: 409 };

  const syncedAt = Math.min(teams.directorySyncedAt, devices.directorySyncedAt);
  const expiresAt = syncedAt + organizationAccessMaxAge;
  if (now >= expiresAt) throw { status: 410 };
  return {
    session: { ...fixtureSession(teams), syncedAt: new Date(syncedAt).toISOString() },
    expiresAt,
  };
}

export function endsWorkspace(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 401 || error.status === 403 || error.status === 409 || error.status === 410;
}
