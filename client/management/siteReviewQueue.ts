import type { SiteReviewQueueItem, SiteReviewQueuePage, SiteReviewQueueStatus } from "../src/components/management/contracts.ts";

const PAGE_FIELDS = ["scopeRevision", "asOf", "items"];
const ITEM_FIELDS = ["siteId", "cause", "affected", "status"];
const CHANGE_ITEM_FIELDS = [...ITEM_FIELDS, "changeRevision"];
const ESCALATION_ITEM_FIELDS = [...CHANGE_ITEM_FIELDS, "escalation"];
const ESCALATION_FIELDS = ["since", "level"];
const STATUS_ORDER: readonly SiteReviewQueueStatus[] = ["new", "unclaimed", "mine", "other"];

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validEscalation(value: unknown, status: unknown, asOf: number): boolean {
  if (status !== "new") return value === null;
  if (!exactRecord(value, ESCALATION_FIELDS) || !validTimestamp(value.since)) return false;
  const age = asOf - Date.parse(value.since);
  if (age < 0) return false;
  const level = age < 900_000 ? "observing" : age < 3_600_000 ? "review" : "priority";
  return value.level === level;
}

function validItem(value: unknown, fields: readonly string[], asOf: number): value is SiteReviewQueueItem {
  if (!exactRecord(value, fields)) return false;
  const { siteId, cause, affected, status, changeRevision } = value;
  return typeof siteId === "string" && siteId.trim().length > 0 &&
    (cause === "collection-outage" || cause === "report-delay") &&
    typeof affected === "number" && Number.isSafeInteger(affected) && affected > 0 &&
    STATUS_ORDER.some(candidate => candidate === status) &&
    (fields === ITEM_FIELDS || (typeof changeRevision === "string" && changeRevision.length === 64 &&
      /^[0-9a-f]{64}$/.test(changeRevision))) &&
    (fields !== ESCALATION_ITEM_FIELDS || validEscalation(value.escalation, status, asOf));
}

function follows(previous: SiteReviewQueueItem, item: SiteReviewQueueItem): boolean {
  if (previous.status !== item.status) return STATUS_ORDER.indexOf(previous.status) < STATUS_ORDER.indexOf(item.status);
  if (previous.cause !== item.cause) return previous.cause === "collection-outage";
  if (previous.affected !== item.affected) return previous.affected > item.affected;
  return previous.siteId < item.siteId;
}

export function validSiteReviewQueue(
  value: unknown, includeChanges = false, includeEscalation = false,
): value is SiteReviewQueuePage {
  if (typeof includeChanges !== "boolean" || typeof includeEscalation !== "boolean" ||
      (includeEscalation && !includeChanges)) return false;
  if (!exactRecord(value, PAGE_FIELDS)) return false;
  const { scopeRevision, asOf, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      !validTimestamp(asOf) || !Array.isArray(items)) return false;

  const fields = includeEscalation ? ESCALATION_ITEM_FIELDS : includeChanges ? CHANGE_ITEM_FIELDS : ITEM_FIELDS;
  const asOfMs = Date.parse(asOf);
  const siteIds = new Set<string>();
  let affectedTotal = 0;
  let previous: SiteReviewQueueItem | undefined;
  for (const item of items) {
    if (!validItem(item, fields, asOfMs) || siteIds.has(item.siteId) ||
        (previous && !follows(previous, item))) return false;
    affectedTotal += item.affected;
    if (!Number.isSafeInteger(affectedTotal)) return false;
    siteIds.add(item.siteId);
    previous = item;
  }
  return true;
}
