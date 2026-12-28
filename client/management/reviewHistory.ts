import type { SiteReviewHistory } from "../src/components/management/contracts.ts";

const FIELDS = ["observedAt", "reviewAt", "priorityAt"];
const MAX_GAP = 180_000;
const REVIEW_AFTER = 900_000;
const PRIORITY_AFTER = 3_600_000;

function timestamp(value: unknown): number {
  if (typeof value !== "string" || value.length !== 24) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function validSiteReviewHistory(value: unknown): value is SiteReviewHistory | null | undefined {
  if (value === undefined || value === null) return true;
  if (typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(value, field))) return false;

  const { observedAt, reviewAt, priorityAt } = value as Record<string, unknown>;
  const observed = timestamp(observedAt);
  if (!Number.isFinite(observed)) return false;
  if (reviewAt === null) return priorityAt === null;

  const reviewAge = timestamp(reviewAt) - observed;
  if (!(reviewAge >= REVIEW_AFTER && reviewAge < REVIEW_AFTER + MAX_GAP)) return false;
  if (priorityAt === null) return true;

  const priorityAge = timestamp(priorityAt) - observed;
  return priorityAge >= PRIORITY_AFTER && priorityAge < PRIORITY_AFTER + MAX_GAP;
}
