import type {
  GroupPreflightPage, GroupPreflightQuery, GroupPreflightReason,
} from "../src/components/management/contracts.ts";
import { checkReasons } from "../src/components/management/preflightTriage.ts";
import { validBulkPreflightItem } from "./bulkPreflight.ts";
import { exactRecord, groupScopeParams, validCount, validTimestamp } from "./groupHealth.ts";

const PAGE_KEYS = ["scopeRevision", "asOf", "siteId", "groupId", "reason", "device", "total", "counts", "items"];
const REASONS = [
  "space", "windows", "macos", "linux", "unknown", "evidence", "clear",
] as const satisfies readonly GroupPreflightReason[];
const PAGE_SIZE = 20;

export function groupPreflightPath({ siteId, groupId, reason, device }: GroupPreflightQuery): string | null {
  const params = groupScopeParams({ siteId, groupId });
  if (params === null || (reason !== null && !REASONS.includes(reason)) ||
      (device !== null && (typeof device !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(device)))) return null;
  if (reason !== null) params.set("reason", reason);
  if (device !== null) params.set("device", device);
  return "/group-preflight?" + params;
}

function validCounts(value: unknown, total: number): value is Record<GroupPreflightReason, number> {
  return exactRecord(value, REASONS) && REASONS.every(key => {
    const count = value[key];
    return validCount(count) && count <= total;
  });
}

function countsFit(counts: Record<GroupPreflightReason, number>, total: number): boolean {
  // Evidence and clear each occupy an entire row. Platform reasons cannot overlap one another.
  const remaining = total - counts.evidence - counts.clear;
  const withoutPlatform = remaining - counts.windows - counts.macos - counts.linux;
  return withoutPlatform >= 0 && counts.space <= remaining && counts.unknown <= remaining &&
    withoutPlatform - counts.space - counts.unknown <= 0;
}

export function validGroupPreflightPage(value: unknown, query: GroupPreflightQuery): value is GroupPreflightPage {
  if (!exactRecord(value, PAGE_KEYS)) return false;
  const { scopeRevision, asOf, siteId, groupId, reason, device, total, counts, items } = value;
  if (typeof scopeRevision !== "string" || scopeRevision === "" || scopeRevision.trim() !== scopeRevision ||
      !validTimestamp(asOf) || siteId !== query.siteId || groupId !== query.groupId ||
      reason !== query.reason || device !== query.device || !validCount(total) ||
      (device !== null && total > 1) || !validCounts(counts, total) || !Array.isArray(items)) return false;

  const expected = query.reason === null ? total : counts[query.reason];
  if (items.length !== Math.min(PAGE_SIZE, expected)) return false;
  const remaining = { ...counts };
  const asOfMs = Date.parse(asOf);
  let previousId = "";
  for (const item of items) {
    if (!validBulkPreflightItem(item, asOfMs) || item.id <= previousId ||
        (device !== null && item.id !== device)) return false;
    previousId = item.id;
    const reasons = checkReasons(item);
    const keys: readonly GroupPreflightReason[] = reasons.length === 0 ? ["clear"] : reasons;
    if (query.reason !== null && !keys.includes(query.reason)) return false;
    for (const key of keys) {
      if (--remaining[key] < 0) return false;
    }
  }
  return countsFit(remaining, total - items.length);
}
