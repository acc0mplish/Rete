import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { organizationAccessMaxAge } from "../organizationAccess.ts";
import { readReportFields, reportKeys, type DeviceReport } from "./report.ts";

export type DeviceCommand =
  | { action: "list"; query: string }
  | { action: "detail"; id: string }
  | { action: "export" };

export type DeviceTransport = {
  request(command: DeviceCommand, signal: AbortSignal): Promise<unknown>;
};

export type ScopedDeviceRow = Readonly<{
  id: string;
  name: string;
  siteId: string;
  groupId: string;
  report?: DeviceReport;
}>;

export type DeviceSnapshot = Readonly<{
  organizationId: string;
  principalId: string;
  scopeRevision: string;
  checkedAt: number;
  directorySyncedAt: number;
  canExport: boolean;
  rows: readonly ScopedDeviceRow[];
}>;

const snapshotKeys = ["organizationId", "principalId", "scopeRevision", "checkedAt",
  "directorySyncedAt", "canExport", "rows"];
const rowKeys = ["id", "name", "siteId", "groupId"];
const reportedRowKeys = [...rowKeys, "report"];

export function canViewScopedDevices(session: ManagementSession): boolean {
  return session.permissions.organization && session.permissions.clients &&
    session.principal.role === "admin" && nonblank(session.scopeRevision);
}

function ownData(value: object, key: PropertyKey): PropertyDescriptor | undefined {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property : undefined;
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(value).length !== keys.length) return null;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const property = ownData(value, key);
    if (!property) return null;
    result[key] = property.value;
  }
  return result;
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function deviceSnapshotDeadline(snapshot: DeviceSnapshot): number {
  return snapshot.directorySyncedAt + organizationAccessMaxAge + 1;
}

function readRows(
  value: unknown, session: ManagementSession, command: DeviceCommand, checkedAt: number,
): readonly ScopedDeviceRow[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > 200 ||
      Reflect.ownKeys(value).length !== length + 1 || (command.action === "detail" && length !== 1)) return null;
  const query = command.action === "list" ? command.query.trim().toLowerCase() : "";
  const ids = new Set<string>();
  const sites = new Set(session.scope.sites.map(site => site.id));
  const groups = new Map(session.scope.groups.map(group => [group.id, group.siteId]));
  const rows: ScopedDeviceRow[] = [];
  let includesReports: boolean | undefined;
  for (let index = 0; index < length; index++) {
    const entry: unknown = ownData(value, index)?.value;
    if (!entry || typeof entry !== "object") return null;
    const hasReport = Object.hasOwn(entry, "report");
    if ((hasReport && command.action === "export") ||
        (includesReports !== undefined && includesReports !== hasReport)) return null;
    includesReports = hasReport;
    const row = record(entry, hasReport ? reportedRowKeys : rowKeys);
    if (!row) return null;
    const { id, name, siteId, groupId } = row;
    if (!nonblank(id) || !nonblank(name) || !nonblank(siteId) || !nonblank(groupId) ||
        ids.has(id) || !sites.has(siteId) || groups.get(groupId) !== siteId ||
        (command.action === "detail" && id !== command.id) ||
        (!id.toLowerCase().includes(query) && !name.toLowerCase().includes(query))) return null;
    ids.add(id);
    const minimal = { id, name, siteId, groupId };
    if (hasReport) {
      const fields = record(row.report, reportKeys);
      const report = fields && readReportFields(fields, checkedAt);
      if (!report) return null;
      rows.push(Object.freeze({ ...minimal, report }));
    } else {
      rows.push(Object.freeze(minimal));
    }
  }
  return Object.freeze(rows);
}

export function inspectDeviceSnapshot(value: unknown, session: ManagementSession, command: DeviceCommand, now: number):
  { status: "ready"; snapshot: DeviceSnapshot } | { status: "invalid" | "expired" } {
  try {
    if (!canViewScopedDevices(session) || !timestamp(now)) return { status: "invalid" };
    const data = record(value, snapshotKeys);
    if (!data) return { status: "invalid" };
    const { organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt, canExport } = data;
    if (!nonblank(organizationId) || organizationId !== session.organization.id ||
        !nonblank(principalId) || principalId !== session.principal.id ||
        !nonblank(scopeRevision) || scopeRevision !== session.scopeRevision ||
        !timestamp(checkedAt) || !timestamp(directorySyncedAt) || directorySyncedAt > checkedAt ||
        checkedAt > now || typeof canExport !== "boolean" || (command.action === "export" && !canExport)) {
      return { status: "invalid" };
    }
    const rows = readRows(data.rows, session, command, checkedAt);
    if (!rows) return { status: "invalid" };
    const snapshot = Object.freeze({ organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt, canExport, rows });
    return now < deviceSnapshotDeadline(snapshot) ? { status: "ready", snapshot } : { status: "expired" };
  } catch {
    return { status: "invalid" };
  }
}

export function parseDeviceSnapshot(
  value: unknown, session: ManagementSession, command: DeviceCommand, now: number,
): DeviceSnapshot | null {
  const result = inspectDeviceSnapshot(value, session, command, now);
  return result.status === "ready" ? result.snapshot : null;
}
