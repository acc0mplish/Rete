import type { Option, SiteReviewQueueItem, SiteReviewQueueStatus } from "./contracts";

export interface QueueFilters {
  status: SiteReviewQueueStatus | "all";
  cause: SiteReviewQueueItem["cause"] | "all";
  query?: string;
}

function normalizeSearch(value: string): string {
  return value.trim().toLowerCase().normalize("NFC");
}

export function filterQueue(
  items: readonly SiteReviewQueueItem[],
  sites: ReadonlyMap<string, Option>,
  filters: QueueFilters,
): readonly SiteReviewQueueItem[] {
  const query = normalizeSearch(filters.query ?? "");

  return items.filter(item => {
    const site = sites.get(item.siteId);
    if (!site) return false;
    if (filters.status !== "all" && item.status !== filters.status) return false;
    if (filters.cause !== "all" && item.cause !== filters.cause) return false;

    return !query || normalizeSearch(site.label).includes(query)
      || normalizeSearch(item.siteId).includes(query);
  });
}
