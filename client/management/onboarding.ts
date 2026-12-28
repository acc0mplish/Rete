import type { OnboardingCounts, OnboardingItem, OnboardingPage, OnboardingQuery, OnboardingStage } from "../src/components/management/contracts.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";
import { validOnboardingExceptionQuery, validOnboardingExceptions } from "./onboardingExceptions.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STAGES = new Set<OnboardingStage>(["planned", "awaiting", "suspended"]);

const PAGE_FIELDS = ["scopeRevision", "total", "items", "nextCursor"];
const COUNT_PAGE_FIELDS = [...PAGE_FIELDS, "counts"];
const AGE_PAGE_FIELDS = [...COUNT_PAGE_FIELDS, "asOf"];
const ROW_FIELDS = ["id", "name", "siteId", "generation", "stage", "collectionOutage"];
const AGE_ROW_FIELDS = [...ROW_FIELDS, "since"];
const REVIEW_ROW_FIELDS = [...ROW_FIELDS, "reviewState"];
const REVIEW_STATES = new Set<OnboardingItem["reviewState"]>(["missing", "pending", "approved", "revoked"]);
const SINCE_FIELDS = ["kind", "recordedAt"];
const EVENT_KINDS = new Set(["registered", "moved", "replaced", "reactivated"]);
const DAY_MS = 86_400_000;

export function onboardingPath(query: OnboardingQuery): string | null {
  const { q, site, stage, cursor, collection, age, review, exception, reason, ownership } = query;
  const validCollection = collection === "all" || collection === "outage" || collection === "unflagged";
  if (age !== undefined && (stage !== "awaiting" ||
      !validCollection ||
      (age !== "all" && age !== "day" && age !== "unknown"))) return null;
  if (review !== undefined && (stage !== "planned" || !validCollection || age !== undefined ||
      (review !== "all" && !REVIEW_STATES.has(review)))) return null;
  if (!validOnboardingExceptionQuery(query)) return null;
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  if (site !== null) params.set("site", site);
  if (stage !== null) params.set("stage", stage);
  if (cursor !== null) params.set("cursor", cursor);
  if (collection !== undefined) params.set("collection", collection);
  if (age !== undefined) params.set("age", age);
  if (review !== undefined) params.set("review", review);
  if (exception !== undefined) params.set("exception", exception);
  if (reason !== undefined) params.set("reason", reason);
  if (ownership !== undefined) params.set("ownership", ownership);
  return params.size ? "/onboarding?" + params : "/onboarding";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validGeneration(value: number | null): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function selectedCount(counts: OnboardingCounts | undefined, query: OnboardingQuery): number | null {
  if (!exactRecord(counts, [...STAGES])) return null;
  let overall = 0;
  let selected = 0;
  for (const stage of STAGES) {
    const bucket = counts[stage];
    if (!exactRecord(bucket, ["outage", "unflagged"]) ||
        !Number.isSafeInteger(bucket.outage) || bucket.outage < 0 ||
        !Number.isSafeInteger(bucket.unflagged) || bucket.unflagged < 0) return null;
    overall += bucket.outage + bucket.unflagged;
    if (query.stage === null || query.stage === stage) {
      if (query.collection !== "unflagged") selected += bucket.outage;
      if (query.collection !== "outage") selected += bucket.unflagged;
    }
  }
  return Number.isSafeInteger(overall) ? selected : null;
}

export function validOnboardingPage(data: OnboardingPage, query: OnboardingQuery): boolean {
  const includesAge = query.age !== undefined;
  const includesReview = query.review !== undefined;
  const includesCounts = query.collection !== undefined;
  const { exception, reason, ownership } = query;
  if (!validOnboardingExceptionQuery(query)) return false;
  const baseFields = includesAge ? AGE_PAGE_FIELDS : includesCounts ? COUNT_PAGE_FIELDS : PAGE_FIELDS;
  const baseRowFields = includesAge ? AGE_ROW_FIELDS : includesReview ? REVIEW_ROW_FIELDS : ROW_FIELDS;
  const fields = [...baseFields];
  if (exception !== undefined) fields.push("exceptionCounts");
  if (reason !== undefined) fields.push("reason");
  if (ownership !== undefined) fields.push("ownership");
  const rowFields = exception === undefined ? baseRowFields : [...baseRowFields, "exception"];
  if (!exactRecord(data, fields) || data.reason !== reason || data.ownership !== ownership ||
      !nonempty(data.scopeRevision) ||
      !Number.isSafeInteger(data.total) || !Array.isArray(data.items) ||
      data.items.length > PAGE_SIZE || data.items.length > data.total) return false;
  const selected = includesCounts ? selectedCount(data.counts, query) : null;
  const narrowedByReview = includesReview && query.review !== "all";
  if (includesCounts) {
    const narrowed = narrowedByReview || query.age === "day" || query.age === "unknown" || exception !== undefined;
    if (selected === null || (narrowed ? data.total > selected : data.total !== selected)) return false;
  } else if ("counts" in data) return false;

  const asOf = data.asOf;
  if (includesAge && !validTimestamp(asOf)) return false;
  const asOfMs = asOf === undefined ? NaN : Date.parse(asOf);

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
    if (!exactRecord(row, rowFields) ||
        typeof row.id !== "string" || !DEVICE_ID.test(row.id) || row.id <= previousId ||
        !nonempty(row.name) || !nonempty(row.siteId) ||
        typeof row.collectionOutage !== "boolean" || !STAGES.has(row.stage) ||
        (row.stage === "planned" ? row.generation !== null : !validGeneration(row.generation)) ||
        !row.id.toLowerCase().includes(q) || (query.site !== null && row.siteId !== query.site) ||
        (query.stage !== null && row.stage !== query.stage)) return false;
    if (includesReview && (!REVIEW_STATES.has(row.reviewState) ||
        (query.review !== "all" && row.reviewState !== query.review))) return false;
    if (includesAge) {
      if (row.stage !== "awaiting") return false;
      const since = row.since;
      if (since === null) {
        if (query.age === "day") return false;
      } else {
        if (query.age === "unknown" || !exactRecord(since, SINCE_FIELDS) || !EVENT_KINDS.has(since.kind) ||
            !validTimestamp(since.recordedAt)) return false;
        const elapsed = asOfMs - Date.parse(since.recordedAt);
        if (elapsed < (query.age === "day" ? DAY_MS : 0)) return false;
      }
    }
    const bucket = row.collectionOutage ? "outage" : "unflagged";
    if (query.collection !== undefined && query.collection !== "all" && query.collection !== bucket) return false;
    if (data.counts && ++observed[row.stage][bucket] > data.counts[row.stage][bucket]) return false;
    previousId = row.id;
  }
  return exception === undefined ||
    (selected !== null && validOnboardingExceptions(data, exception, selected, narrowedByReview, reason, ownership));
}
