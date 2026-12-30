import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { canReviewOrganization, organizationAccessMaxAge } from "../organizationAccess.ts";

type Team = Readonly<{ id: string; label: string }>;

export type TeamRow = Readonly<{
  id: string;
  label: string;
  alias: string | null;
  teamId: string | null;
  eligibleTeamIds: readonly string[];
}>;

export type TeamSnapshot = Readonly<{
  organizationId: string;
  principalId: string;
  scopeRevision: string;
  version: string;
  checkedAt: number;
  directorySyncedAt: number;
  canAssign: boolean;
  canEdit: boolean;
  teams: readonly Team[];
  rows: readonly TeamRow[];
}>;

export type TeamCommand = Pick<TeamSnapshot, "organizationId" | "principalId" | "scopeRevision" | "version"> & {
  memberId: string;
} & (
  | { action: "assign"; teamId: string | null }
  | { action: "edit"; alias: string | null }
);

export type TeamTransport = {
  load(signal: AbortSignal): Promise<unknown>;
  save(command: TeamCommand, signal: AbortSignal): Promise<unknown>;
};

const snapshotKeys = [
  "organizationId", "principalId", "scopeRevision", "version", "checkedAt",
  "directorySyncedAt", "canAssign", "canEdit", "teams", "rows",
];
const teamKeys = ["id", "label"];
const rowKeys = ["id", "label", "alias", "teamId", "eligibleTeamIds"];

function enumerableData(value: object, key: PropertyKey): PropertyDescriptor | null {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property : null;
}

function readRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object") return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== keys.length) {
    return null;
  }
  const record: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const property = enumerableData(value, key);
    if (!property) return null;
    record[key] = property.value;
  }
  return record;
}

function readArray(value: unknown, limit: number): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const lengthProperty = Object.getOwnPropertyDescriptor(value, "length");
  const length: unknown = lengthProperty?.value;
  if (!lengthProperty || lengthProperty.enumerable || !Object.hasOwn(lengthProperty, "value") ||
      typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > limit ||
      Reflect.ownKeys(value).length !== length + 1) return null;
  const entries: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const property = enumerableData(value, index);
    if (!property) return null;
    entries.push(property.value);
  }
  return entries;
}

function validIdentifier(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit &&
    !/[^A-Za-z0-9_-]/.test(value);
}

function positiveTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validLabel(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2 * limit &&
    value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value) &&
    [...value].length <= limit;
}

export function validTeamAlias(value: unknown): value is string {
  return validLabel(value, 60);
}

function readRow(value: unknown, teamIds: ReadonlySet<string>, principalId: string): TeamRow | null {
  const record = readRecord(value, rowKeys);
  if (!record) return null;
  const { id, label, alias, teamId } = record;
  if (!validIdentifier(id, 64) || id === principalId || !validLabel(label, 100) ||
      (alias !== null && !validTeamAlias(alias))) return null;

  const entries = readArray(record.eligibleTeamIds, teamIds.size);
  if (!entries?.length) return null;
  const eligible = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string" || !teamIds.has(entry) || eligible.has(entry)) return null;
    eligible.add(entry);
  }
  if (teamId !== null && (typeof teamId !== "string" || !eligible.has(teamId))) return null;
  return Object.freeze({ id, label, alias, teamId, eligibleTeamIds: Object.freeze([...eligible]) });
}

export function readTeamSnapshot(value: unknown, session: ManagementSession, now: number): TeamSnapshot | null {
  try {
    if (!canReviewOrganization(session) || !positiveTime(now)) return null;
    const record = readRecord(value, snapshotKeys);
    if (!record) return null;
    const { organizationId, principalId, scopeRevision, version, checkedAt, directorySyncedAt, canAssign, canEdit } = record;
    if (!validIdentifier(organizationId, 64) || organizationId !== session.organization.id ||
        !validIdentifier(principalId, 64) || principalId !== session.principal.id ||
        !validIdentifier(scopeRevision, 128) || scopeRevision !== session.scopeRevision ||
        !validIdentifier(version, 128) || !positiveTime(checkedAt) || !positiveTime(directorySyncedAt) ||
        directorySyncedAt > checkedAt || checkedAt > now || now - directorySyncedAt > organizationAccessMaxAge ||
        typeof canAssign !== "boolean" || typeof canEdit !== "boolean") return null;

    const teamEntries = readArray(record.teams, 100);
    const rowEntries = readArray(record.rows, 200);
    if (!teamEntries || !rowEntries) return null;
    const teams: Team[] = [];
    const teamIds = new Set<string>();
    for (const entry of teamEntries) {
      const team = readRecord(entry, teamKeys);
      if (!team || !validIdentifier(team.id, 64) || !validLabel(team.label, 100) || teamIds.has(team.id)) return null;
      teamIds.add(team.id);
      teams.push(Object.freeze({ id: team.id, label: team.label }));
    }

    const rows: TeamRow[] = [];
    const rowIds = new Set<string>();
    for (const entry of rowEntries) {
      const row = readRow(entry, teamIds, principalId);
      if (!row || rowIds.has(row.id)) return null;
      rowIds.add(row.id);
      rows.push(row);
    }

    return Object.freeze({
      organizationId, principalId, scopeRevision, version, checkedAt, directorySyncedAt, canAssign, canEdit,
      teams: Object.freeze(teams), rows: Object.freeze(rows),
    });
  } catch {
    return null;
  }
}
