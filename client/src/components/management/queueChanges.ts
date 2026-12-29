import type { Option, SiteReviewQueueItem, SiteReviewQueuePage } from "./contracts.ts";

export type QueueAlert = { readonly item: SiteReviewQueueItem } & (
  | { readonly kind: "added" }
  | { readonly kind: "changed"; readonly previous: Pick<SiteReviewQueueItem, "cause" | "affected"> }
);

export function queueChanges(baseline: SiteReviewQueuePage, current: SiteReviewQueuePage): readonly QueueAlert[] {
  if (baseline.scopeRevision !== current.scopeRevision) return [];

  const previousBySite = new Map(baseline.items.map(item => [item.siteId, item]));
  const alerts: QueueAlert[] = [];
  for (const item of current.items) {
    if (item.status !== "new") continue;

    const previous = previousBySite.get(item.siteId);
    if (previous?.status !== "new") {
      alerts.push({ item, kind: "added" });
    } else if (previous.changeRevision !== item.changeRevision ||
      previous.cause !== item.cause || previous.affected !== item.affected) {
      alerts.push({ item, kind: "changed", previous: { cause: previous.cause, affected: previous.affected } });
    }
  }
  return alerts;
}

export function alertImpact(alerts: readonly QueueAlert[], sites: ReadonlyMap<string, Option>) {
  const rows: { alert: QueueAlert; site: Option }[] = [];
  const totals = {
    all: { count: 0, affected: 0 },
    "report-delay": { count: 0, affected: 0 },
    "collection-outage": { count: 0, affected: 0 },
  };
  const seenSiteIds = new Set<string>();

  for (const alert of alerts) {
    const { siteId, cause, affected } = alert.item;
    const site = sites.get(siteId);
    if (!site || seenSiteIds.has(siteId)) continue;

    seenSiteIds.add(siteId);
    rows.push({ alert, site });
    totals.all.count++;
    totals.all.affected += affected;
    totals[cause].count++;
    totals[cause].affected += affected;
  }

  return { rows, totals };
}
