import type {
  GroupRecoveriesPage, GroupRecoveriesQuery, GroupRecoveryItem, ReportRecovery,
} from "../src/components/management/contracts.ts";
import { exactRecord, groupScopeParams, validCount, validTimestamp } from "./groupHealth.ts";

const PAGE_KEYS = ["scopeRevision", "asOf", "from", "siteId", "groupId", "phase", "device", "counts", "items"];
const COLLECTION_PAGE_KEYS = [...PAGE_KEYS, "collectionOutage"];
const OUTAGE_KEYS = ["lastConfirmedAt"];
const ITEM_KEYS = ["id", "generation", "lastReportAt", "recovery"];
const RECOVERY_KEYS = ["phase", "previousAt", "firstAt", "confirmedAt"];
const PHASES = ["observing", "confirmed"] as const;
const WINDOW_MS = 86_400_000;
const REPORT_INTERVAL_MS = 180_000;
const PAGE_SIZE = 20;

function validDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function groupRecoveriesPath({
  siteId, groupId, phase, device, includeCollection,
}: GroupRecoveriesQuery): string | null {
  const params = groupScopeParams({ siteId, groupId });
  if (params === null || (phase !== null && !PHASES.includes(phase)) ||
      (device !== null && !validDeviceId(device)) ||
      (includeCollection !== undefined && includeCollection !== true)) return null;
  if (phase !== null) params.set("phase", phase);
  if (device !== null) params.set("device", device);
  if (includeCollection === true) params.set("collection", "1");
  return "/group-recoveries?" + params;
}

function validRecovery(value: unknown, last: number, from: number): value is ReportRecovery {
  if (!exactRecord(value, RECOVERY_KEYS)) return false;
  const { phase, previousAt, firstAt, confirmedAt } = value;
  if (!validTimestamp(previousAt) || !validTimestamp(firstAt)) return false;
  const first = Date.parse(firstAt);
  if (first <= from || first - Date.parse(previousAt) <= REPORT_INTERVAL_MS) return false;
  if (phase === "observing") return confirmedAt === null && first === last;
  if (phase !== "confirmed" || !validTimestamp(confirmedAt)) return false;
  const confirmed = Date.parse(confirmedAt);
  return confirmed >= first && confirmed - first <= REPORT_INTERVAL_MS && confirmed <= last;
}

function validItem(
  value: unknown, query: GroupRecoveriesQuery, asOf: number, from: number,
): value is GroupRecoveryItem {
  if (!exactRecord(value, ITEM_KEYS)) return false;
  const { id, generation, lastReportAt, recovery } = value;
  if (!validDeviceId(id) || (query.device !== null && id !== query.device) ||
      !validCount(generation) || generation === 0 || !validTimestamp(lastReportAt)) return false;
  const last = Date.parse(lastReportAt);
  return last <= asOf && asOf - last <= REPORT_INTERVAL_MS &&
    validRecovery(recovery, last, from) && (query.phase === null || recovery.phase === query.phase);
}

function ordered(previous: GroupRecoveryItem, current: GroupRecoveryItem): boolean {
  if (previous.recovery.phase !== current.recovery.phase) return previous.recovery.phase === "observing";
  if (previous.recovery.firstAt !== current.recovery.firstAt) {
    return previous.recovery.firstAt > current.recovery.firstAt;
  }
  return previous.id < current.id;
}

export function validGroupRecoveriesPage(
  value: unknown, query: GroupRecoveriesQuery,
): value is GroupRecoveriesPage {
  const { includeCollection } = query;
  if (includeCollection !== undefined && includeCollection !== true) return false;
  if (!exactRecord(value, includeCollection === true ? COLLECTION_PAGE_KEYS : PAGE_KEYS)) return false;
  const { scopeRevision, asOf, from, siteId, groupId, phase, device, counts, items } = value;
  if (typeof scopeRevision !== "string" || scopeRevision === "" || scopeRevision.trim() !== scopeRevision ||
      !validTimestamp(asOf) || !validTimestamp(from) || siteId !== query.siteId || groupId !== query.groupId ||
      phase !== query.phase || device !== query.device || !exactRecord(counts, PHASES) || !Array.isArray(items)) return false;

  const asOfMs = Date.parse(asOf);
  const fromMs = Date.parse(from);
  const { observing, confirmed } = counts;
  if (asOfMs - fromMs !== WINDOW_MS || !validCount(observing) || !validCount(confirmed)) return false;

  const { collectionOutage } = value;
  if (includeCollection === true && collectionOutage !== null) {
    if (!exactRecord(collectionOutage, OUTAGE_KEYS)) return false;
    const { lastConfirmedAt } = collectionOutage;
    return (lastConfirmedAt === null || (validTimestamp(lastConfirmedAt) && Date.parse(lastConfirmedAt) <= asOfMs)) &&
      observing === 0 && confirmed === 0 && items.length === 0;
  }

  const total = observing + confirmed;
  if (!Number.isSafeInteger(total) || (query.device !== null && total > 1)) return false;
  const expectedObserving = query.phase === "confirmed" ? 0 : Math.min(PAGE_SIZE, observing);
  const expectedConfirmed = query.phase === "observing" ? 0 : Math.min(PAGE_SIZE - expectedObserving, confirmed);
  if (items.length !== expectedObserving + expectedConfirmed) return false;

  const ids = new Set<string>();
  let previous: GroupRecoveryItem | undefined;
  let observed = 0;
  for (const item of items) {
    if (!validItem(item, query, asOfMs, fromMs) || ids.has(item.id) || (previous && !ordered(previous, item))) {
      return false;
    }
    ids.add(item.id);
    if (item.recovery.phase === "observing") observed++;
    previous = item;
  }
  return observed === expectedObserving;
}
