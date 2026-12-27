import type { AssetLookup, AssetRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const LOOKUP_FIELDS = ["scopeRevision", "asOf", "id", "record"];
const PLANNED_FIELDS = ["kind", "siteId", "name"];
const ACTIVE_FIELDS = [
  ...PLANNED_FIELDS, "generation", "lastReportAt", "suspended", "collectionOutage", "event", "recordedAt",
];
const RETIRED_FIELDS = ["kind", "siteId", "generation", "retiredAt"];
const ACTIVE_EVENTS: ReadonlySet<unknown> = new Set(["registered", "baseline", "moved", "replaced", "reactivated"]);

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validGeneration(value: unknown): boolean {
  return validCount(value) && value >= 1;
}

function hasAssetKind(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "kind");
}

function validAssetRecord(value: unknown): value is AssetRecord {
  if (!hasAssetKind(value)) return false;
  switch (value.kind) {
    case "planned":
      return exactRecord(value, PLANNED_FIELDS) && nonblank(value.siteId) && nonblank(value.name);
    case "active":
      return exactRecord(value, ACTIVE_FIELDS) && nonblank(value.siteId) && nonblank(value.name) &&
        validGeneration(value.generation) && (value.lastReportAt === null || validTimestamp(value.lastReportAt)) &&
        typeof value.suspended === "boolean" && typeof value.collectionOutage === "boolean" &&
        ACTIVE_EVENTS.has(value.event) && validTimestamp(value.recordedAt);
    case "retired":
      return exactRecord(value, RETIRED_FIELDS) && nonblank(value.siteId) &&
        validGeneration(value.generation) && validTimestamp(value.retiredAt);
    default:
      return false;
  }
}

export function validAssetLookup(value: unknown, id: string): value is AssetLookup {
  return exactRecord(value, LOOKUP_FIELDS) &&
    nonblank(value.scopeRevision) && value.scopeRevision.trim() === value.scopeRevision &&
    validTimestamp(value.asOf) && value.id === id &&
    (value.record === null || validAssetRecord(value.record));
}
