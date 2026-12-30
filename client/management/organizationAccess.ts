import type { ManagementSession } from "../src/components/management/contracts.ts";
import { validCount } from "./groupHealth.ts";

export const organizationAccessPermissions = Object.freeze([
  "member.read", "member.assign", "member.edit", "device.read", "session.run",
  "policy.release", "request.approve", "export", "role.manage", "report.manage",
] as const);

type Permission = typeof organizationAccessPermissions[number];
type Row = Readonly<{
  id: string;
  label: string;
  role: "admin" | "viewer";
  siteCount: number;
  groupCount: number;
  permissions: readonly Permission[];
}>;

export type OrganizationAccessSnapshot = Readonly<{
  organizationId: string;
  principalId: string;
  scopeRevision: string;
  checkedAt: number;
  directorySyncedAt: number;
  rows: readonly Row[];
}>;

export const organizationAccessMaxAge = 5 * 60 * 1000;

const fields = ["organizationId", "principalId", "scopeRevision", "checkedAt", "directorySyncedAt", "rows"];
const rowFields = ["id", "label", "role", "siteCount", "groupCount", "permissions"];
const permissionSet: ReadonlySet<unknown> = new Set(organizationAccessPermissions);

function readRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object") return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const record: Record<string, unknown> = {};
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return null;
    record[key] = property.value;
  }
  return record;
}

function readArray(value: unknown, limit: number): unknown[] | null {
  if (!Array.isArray(value) || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) return null;
  const result: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return null;
    result.push(property.value);
  }
  return result;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function positiveTime(value: unknown): value is number {
  return validCount(value) && value > 0;
}

function readRow(value: unknown): Row | null {
  const record = readRecord(value, rowFields);
  if (!record) return null;
  const { id, label, role, siteCount, groupCount } = record;
  if (!validId(id) || typeof label !== "string" || label.length > 160 || !label.trim() ||
      /[\p{Cc}\p{Cf}]/u.test(label) || (role !== "admin" && role !== "viewer") ||
      !validCount(siteCount) || !validCount(groupCount)) return null;
  const permissions = readArray(record.permissions, organizationAccessPermissions.length);
  if (!permissions || !permissions.every((permission): permission is Permission => permissionSet.has(permission)) ||
      new Set(permissions).size !== permissions.length) return null;
  return Object.freeze({ id, label, role, siteCount, groupCount, permissions: Object.freeze(permissions) });
}

export function readOrganizationAccessSnapshot(value: unknown): OrganizationAccessSnapshot | null {
  try {
    const record = readRecord(value, fields);
    if (!record) return null;
    const { organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt } = record;
    if (!validId(organizationId) || !validId(principalId) ||
        typeof scopeRevision !== "string" || !scopeRevision.trim() ||
        !positiveTime(checkedAt) || !positiveTime(directorySyncedAt) || directorySyncedAt > checkedAt) return null;
    const entries = readArray(record.rows, 200);
    if (!entries) return null;
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const row = readRow(entry);
      if (!row || seen.has(row.id)) return null;
      seen.add(row.id);
      rows.push(row);
    }
    return Object.freeze({ organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt, rows: Object.freeze(rows) });
  } catch {
    return null;
  }
}

export function canReviewOrganization(session: ManagementSession): boolean {
  return session?.permissions?.organization === true && session.principal?.role === "admin" &&
    validId(session.organization?.id) && validId(session.principal.id);
}

export function matchesOrganizationAccess(snapshot: OrganizationAccessSnapshot, session: ManagementSession): boolean {
  return canReviewOrganization(session) && snapshot.organizationId === session.organization.id &&
    snapshot.principalId === session.principal.id && snapshot.scopeRevision === session.scopeRevision;
}

export function readOrganizationAccess(value: unknown, session: ManagementSession, now: number): OrganizationAccessSnapshot | null {
  if (!canReviewOrganization(session) || !positiveTime(now)) return null;
  const snapshot = readOrganizationAccessSnapshot(value);
  return snapshot && snapshot.checkedAt <= now && matchesOrganizationAccess(snapshot, session) ? snapshot : null;
}
