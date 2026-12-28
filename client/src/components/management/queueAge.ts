import type { SiteReviewQueueItem, SiteReviewQueuePage } from "./contracts.ts";

export type QueueAge = {
  readonly item: SiteReviewQueueItem;
  readonly since: string;
  readonly minutes: number;
};

export type QueueObservation = {
  readonly scopeRevision: string;
  readonly asOf: string;
  readonly rows: readonly QueueAge[];
  readonly shared?: true;
};

const MAX_OBSERVATION_GAP_MS = 180_000;
const MINUTE_MS = 60_000;

export function observeQueue(previous: QueueObservation | null, page: SiteReviewQueuePage): QueueObservation;
export function observeQueue(
  previous: QueueObservation | null, page: SiteReviewQueuePage, shared: boolean,
): QueueObservation | null;
export function observeQueue(
  previous: QueueObservation | null, page: SiteReviewQueuePage, shared = false,
): QueueObservation | null {
  const asOf = Date.parse(page.asOf);
  if (shared) {
    const rows: QueueAge[] = [];
    for (const item of page.items) {
      if (item.status !== "new") {
        if (item.escalation !== null) return null;
        continue;
      }
      if (!item.escalation) return null;
      const { since } = item.escalation;
      rows.push({ item, since, minutes: Math.floor((asOf - Date.parse(since)) / MINUTE_MS) });
    }
    rows.sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
    return { scopeRevision: page.scopeRevision, asOf: page.asOf, rows, shared: true };
  }

  const previousBySite = new Map<string, QueueAge>();
  if (previous?.scopeRevision === page.scopeRevision && !previous.shared) {
    const gap = asOf - Date.parse(previous.asOf);
    if (gap >= 0 && gap <= MAX_OBSERVATION_GAP_MS) {
      for (const row of previous.rows) previousBySite.set(row.item.siteId, row);
    }
  }

  const rows: QueueAge[] = [];
  for (const item of page.items) {
    const { changeRevision } = item;
    if (item.status !== "new" || changeRevision?.length !== 64 || !/^[0-9a-f]{64}$/.test(changeRevision)) {
      continue;
    }
    const prior = previousBySite.get(item.siteId);
    const since = prior && prior.item.changeRevision === changeRevision &&
      prior.item.cause === item.cause && prior.item.affected === item.affected
      ? prior.since
      : page.asOf;
    rows.push({ item, since, minutes: Math.floor((asOf - Date.parse(since)) / MINUTE_MS) });
  }
  rows.sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
  return { scopeRevision: page.scopeRevision, asOf: page.asOf, rows };
}
