import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { organizationAccessMaxAge } from "../organizationAccess.ts";
import { readTeamSnapshot, type TeamSnapshot } from "../organizationTeam/model.ts";
import { inspectDeviceSnapshot, type DeviceCommand, type DeviceSnapshot } from "../scopedDevices/model.ts";
import { readWorkspaceDuty, type WorkspaceDuty } from "./synthetic-duties.ts";

type Binding = Pick<ManagementSession, "scopeRevision"> & {
  organizationId: string;
  principalId: string;
};

export const initialDevices = Object.freeze({ action: "list", query: "" } satisfies DeviceCommand);

export function readDeviceCommand(command: DeviceCommand): DeviceCommand {
  if (!command || typeof command !== "object") throw { status: 400 };
  const { action, id, query } = Object.getOwnPropertyDescriptors(command);
  if (action?.value === "export") throw { status: 403 };
  if (Reflect.ownKeys(command).length === 2) {
    if (action?.value === "list" && typeof query?.value === "string") {
      return Object.freeze({ action: "list", query: query.value });
    }
    if (action?.value === "detail" && typeof id?.value === "string") {
      return Object.freeze({ action: "detail", id: id.value });
    }
  }
  throw { status: 400 };
}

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

const principalLabels = {
  admin: "합성 관리자",
  roster: "합성 부서 관리자",
  devices: "합성 기기 담당자",
};

function fixtureSession(binding: Binding, duty: WorkspaceDuty["duty"] = "admin"): ManagementSession {
  return Object.freeze({
    organization: Object.freeze({ id: binding.organizationId, label: "합성 조직" }),
    principal: Object.freeze({ id: binding.principalId, label: principalLabels[duty], role: "admin" }),
    permissions: Object.freeze({ organization: true, clients: duty !== "roster" }),
    scopeRevision: binding.scopeRevision,
    scope: Object.freeze({
      sites: Object.freeze([Object.freeze({ id: "s1", label: "합성 사업장" })]),
      groups: Object.freeze([Object.freeze({ id: "group-1", siteId: "s1", label: "합성 그룹" })]),
      os: Object.freeze([]),
    }),
    syncedAt: "",
  });
}

export function checkWorkspaceDuty(value: unknown, now: number) {
  if (!value || typeof value !== "object") throw { status: 409 };
  const revision: unknown = Object.getOwnPropertyDescriptor(value, "scopeRevision")?.value;
  if (typeof revision !== "string") throw { status: 409 };
  return readWorkspaceDuty(value, revision, now);
}

export function dutySession(duty: WorkspaceDuty): ManagementSession {
  return fixtureSession(duty, duty.duty);
}

export function checkTeam(value: unknown, now: number, session = fixtureSession(readBinding(value))) {
  const snapshot = readTeamSnapshot(value, session, now);
  if (!snapshot) throw { status: 409 };
  if (now >= snapshot.directorySyncedAt + organizationAccessMaxAge) throw { status: 410 };
  return snapshot;
}

export function checkDevices(
  value: unknown, command: DeviceCommand, now: number, session = fixtureSession(readBinding(value)),
  allowExport = true,
) {
  const result = inspectDeviceSnapshot(value, session, command, now);
  if (result.status !== "ready") throw { status: result.status === "expired" ? 410 : 409 };
  if (!allowExport && result.snapshot.canExport) throw { status: 409 };
  return result.snapshot;
}

export function bindWorkspace(teams: TeamSnapshot, devices: DeviceSnapshot, now: number): {
  session: ManagementSession;
  expiresAt: number;
} {
  if (teams.organizationId !== devices.organizationId || teams.principalId !== devices.principalId ||
      teams.scopeRevision !== devices.scopeRevision) throw { status: 409 };

  return workspaceDeadline(fixtureSession(teams), Math.min(teams.directorySyncedAt, devices.directorySyncedAt), now);
}

export function workspaceDeadline(session: ManagementSession, syncedAt: number, now: number) {
  const expiresAt = directoryDeadline(syncedAt, now);
  return {
    session: Object.freeze({ ...session, syncedAt: new Date(syncedAt).toISOString() }),
    expiresAt,
  };
}

export function directoryDeadline(syncedAt: number, now: number) {
  const expiresAt = syncedAt + organizationAccessMaxAge;
  if (now >= expiresAt) throw { status: 410 };
  return expiresAt;
}

export function endsWorkspace(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 401 || error.status === 403 || error.status === 409 || error.status === 410;
}
