import type { OnboardingCounts, OnboardingPage, OnboardingQuery, OnboardingStage } from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STAGES = new Set<OnboardingStage>(["planned", "awaiting", "suspended"]);

export function onboardingPath({ q, site, stage, cursor, collection }: OnboardingQuery): string {
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  if (site !== null) params.set("site", site);
  if (stage !== null) params.set("stage", stage);
  if (cursor !== null) params.set("cursor", cursor);
  if (collection !== undefined) params.set("collection", collection);
  return params.size ? "/onboarding?" + params : "/onboarding";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validGeneration(value: number | null): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validCounts(counts: OnboardingCounts | undefined, query: OnboardingQuery, total: number): boolean {
  if (!counts || typeof counts !== "object" || Object.keys(counts).length !== STAGES.size) return false;
  let overall = 0;
  let selected = 0;
  for (const stage of STAGES) {
    const bucket = counts[stage];
    if (!bucket || typeof bucket !== "object" || Object.keys(bucket).length !== 2 ||
        !Number.isSafeInteger(bucket.outage) || bucket.outage < 0 ||
        !Number.isSafeInteger(bucket.unflagged) || bucket.unflagged < 0) return false;
    overall += bucket.outage + bucket.unflagged;
    if (query.stage === null || query.stage === stage) {
      if (query.collection !== "unflagged") selected += bucket.outage;
      if (query.collection !== "outage") selected += bucket.unflagged;
    }
  }
  return Number.isSafeInteger(overall) && selected === total;
}

export function validOnboardingPage(data: OnboardingPage, query: OnboardingQuery): boolean {
  const includesCounts = query.collection !== undefined;
  if (!nonempty(data?.scopeRevision) || Object.keys(data).length !== (includesCounts ? 5 : 4) ||
      !Number.isSafeInteger(data.total) || !Array.isArray(data.items) ||
      data.items.length > PAGE_SIZE || data.items.length > data.total) return false;
  if (includesCounts ? !validCounts(data.counts, query, data.total) : "counts" in data) return false;

  const items: OnboardingPage["items"] = data.items;
  const count = items.length;
  if (query.cursor === null && count !== Math.min(data.total, PAGE_SIZE)) return false;
  if (query.cursor !== null && data.total <= PAGE_SIZE) return false;
  if (data.nextCursor === null) {
    if (query.cursor === null && data.total > count) return false;
    if (query.cursor !== null && count !== (data.total % PAGE_SIZE || PAGE_SIZE)) return false;
  } else if (!nonempty(data.nextCursor) || data.nextCursor.length > MAX_CURSOR_LENGTH ||
      data.nextCursor === query.cursor || count !== PAGE_SIZE ||
      data.total <= (query.cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE)) {
    return false;
  }

  const q = query.q.toLowerCase();
  const observed = {
    planned: { outage: 0, unflagged: 0 },
    awaiting: { outage: 0, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  };
  let previousId = "";
  for (const row of items) {
    if (typeof row?.id !== "string" || !DEVICE_ID.test(row.id) || row.id <= previousId ||
        Object.keys(row).length !== 6 || !nonempty(row.name) || !nonempty(row.siteId) ||
        typeof row.collectionOutage !== "boolean" || !STAGES.has(row.stage) ||
        (row.stage === "planned" ? row.generation !== null : !validGeneration(row.generation)) ||
        !row.id.toLowerCase().includes(q) || (query.site !== null && row.siteId !== query.site) ||
        (query.stage !== null && row.stage !== query.stage)) return false;
    const bucket = row.collectionOutage ? "outage" : "unflagged";
    if (query.collection !== undefined && query.collection !== "all" && query.collection !== bucket) return false;
    if (data.counts && ++observed[row.stage][bucket] > data.counts[row.stage][bucket]) return false;
    previousId = row.id;
  }
  return true;
}
