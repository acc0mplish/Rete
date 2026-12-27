import type { SiteReviewQueueItem, SiteReviewQueuePage, SiteReviewQueueStatus } from "../src/components/management/contracts.ts";

const PAGE_FIELDS = ["scopeRevision", "asOf", "items"];
const ITEM_FIELDS = ["siteId", "cause", "affected", "status"];
const CHANGE_ITEM_FIELDS = [...ITEM_FIELDS, "changeRevision"];
const STATUS_ORDER: readonly SiteReviewQueueStatus[] = ["new", "unclaimed", "mine", "other"];

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validItem(value: unknown, includeChanges: boolean): value is SiteReviewQueueItem {
  if (!exactRecord(value, includeChanges ? CHANGE_ITEM_FIELDS : ITEM_FIELDS)) return false;
  const { siteId, cause, affected, status, changeRevision } = value;
  return typeof siteId === "string" && siteId.trim().length > 0 &&
    (cause === "collection-outage" || cause === "report-delay") &&
    typeof affected === "number" && Number.isSafeInteger(affected) && affected > 0 &&
    STATUS_ORDER.some(candidate => candidate === status) &&
    (!includeChanges || (typeof changeRevision === "string" && changeRevision.length === 64 &&
      /^[0-9a-f]{64}$/.test(changeRevision)));
}

function follows(previous: SiteReviewQueueItem, item: SiteReviewQueueItem): boolean {
  if (previous.status !== item.status) return STATUS_ORDER.indexOf(previous.status) < STATUS_ORDER.indexOf(item.status);
  if (previous.cause !== item.cause) return previous.cause === "collection-outage";
  if (previous.affected !== item.affected) return previous.affected > item.affected;
  return previous.siteId < item.siteId;
}

export function validSiteReviewQueue(value: unknown, includeChanges = false): value is SiteReviewQueuePage {
  if (!exactRecord(value, PAGE_FIELDS)) return false;
  const { scopeRevision, asOf, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      !validTimestamp(asOf) || !Array.isArray(items)) return false;

  const siteIds = new Set<string>();
  let affectedTotal = 0;
  let previous: SiteReviewQueueItem | undefined;
  for (const item of items) {
    if (!validItem(item, includeChanges === true) || siteIds.has(item.siteId) ||
        (previous && !follows(previous, item))) return false;
    affectedTotal += item.affected;
    if (!Number.isSafeInteger(affectedTotal)) return false;
    siteIds.add(item.siteId);
    previous = item;
  }
  return true;
}
