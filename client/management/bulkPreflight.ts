import type {
  BulkPreflightItem, BulkPreflightPage, BulkPreflightRequest, ScopeRevision,
} from "../src/components/management/contracts.ts";
import { copyPreflight } from "../src/components/management/preflightCompare.ts";
import { validPreflightVersion } from "./preflightVersion.ts";

const platforms = ["windows", "macos", "linux", "unknown"] as const;
const spaces = ["insufficient", "unknown", "enough"];
const unavailableStatuses = ["suspended", "outage", "never", "stale", "missing"];
const itemFields = ["id", "generation", "os", "status", "preflight"];
const versionItemFields = [...itemFields, "versionEvidence"];

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function utcMillis(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value ? millis : NaN;
}

function validPreflight(os: BulkPreflightItem["os"], status: string, value: unknown, asOf: number): boolean {
  const preflight = copyPreflight(os, value);
  if (!preflight || preflight.space !== status) return false;
  const age = asOf - Date.parse(preflight.receivedAt);
  return age >= 0 && age <= 180000;
}

function validTargetId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function validBulkPreflightRequest(value: unknown, maxTargets = 100): value is BulkPreflightRequest {
  if (!hasKeys(value, ["targets"]) || !Array.isArray(value.targets) ||
      value.targets.length < 1 || value.targets.length > maxTargets) return false;

  const seen = new Set<string>();
  for (const target of value.targets) {
    if (!hasKeys(target, ["id", "editVersion"]) ||
        !validTargetId(target.id) ||
        typeof target.editVersion !== "string" || !/^[0-9a-f]{64}$/.test(target.editVersion) ||
        seen.has(target.id)) return false;
    seen.add(target.id);
  }
  return true;
}

export function validBulkPreflightItem(item: unknown, asOf: number, includeVersionEvidence = false): item is BulkPreflightItem {
  if (!hasKeys(item, includeVersionEvidence ? versionItemFields : itemFields) ||
      !validTargetId(item.id) ||
      typeof item.generation !== "number" || !Number.isSafeInteger(item.generation) || item.generation < 1 ||
      typeof item.status !== "string") return false;
  const os = platforms.find(platform => platform === item.os);
  if (os === undefined) return false;

  const validPreflightState = spaces.includes(item.status)
    ? validPreflight(os, item.status, item.preflight, asOf)
    : unavailableStatuses.includes(item.status) && item.preflight === null &&
      (item.status !== "never" || item.os === "unknown") &&
      ((item.status !== "stale" && item.status !== "missing") || item.os !== "unknown");
  return validPreflightState && (!includeVersionEvidence ||
    validPreflightVersion(item.versionEvidence, os, item.status, item.preflight, asOf));
}

export function bulkPreflightIdentityMismatch(
  data: unknown, request: BulkPreflightRequest, scopeRevision: ScopeRevision,
): boolean {
  if (!hasKeys(data, ["scopeRevision", "asOf", "items"])) return false;
  const { scopeRevision: revision, items } = data;
  if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) return true;
  return Array.isArray(items) && (items.length !== request.targets.length ||
    items.some((item, index) => validTargetId(item?.id) && item.id !== request.targets[index].id));
}

export function validBulkPreflightPage(
  data: unknown, request: BulkPreflightRequest, scopeRevision: ScopeRevision, includeVersionEvidence = false,
): data is BulkPreflightPage {
  if (!hasKeys(data, ["scopeRevision", "asOf", "items"]) || data.scopeRevision !== scopeRevision ||
      !Array.isArray(data.items) || data.items.length !== request.targets.length) return false;
  const asOf = utcMillis(data.asOf);
  if (!Number.isFinite(asOf)) return false;

  for (const [index, item] of data.items.entries()) {
    if (!validBulkPreflightItem(item, asOf, includeVersionEvidence) || item.id !== request.targets[index].id) return false;
  }
  return true;
}
