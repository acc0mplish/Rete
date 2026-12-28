import type { OnboardingException, OnboardingPage, OnboardingQuery } from "../src/components/management/contracts.ts";
import { exactRecord } from "./groupHealth.ts";

const ACTIVE = ["blocked", "ready", "scheduled"] as const;
const BUCKETS = ["none", ...ACTIVE, "mine"] as const;
const FILTERS = new Set<OnboardingException>(["all", ...BUCKETS]);
const REASONS = new Set(["identity", "approval", "network", "installation", "other"]);
const ROW_FIELDS = ["reason", "retry", "ownerId", "mine"];
const OWNER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function validOnboardingExceptionQuery(query: OnboardingQuery): boolean {
  const { exception, stage, collection, age, reason, ownership } = query;
  if ("reason" in query &&
      (reason === undefined || !REASONS.has(reason) || exception === undefined || exception === "none")) return false;
  if ("ownership" in query &&
      ((ownership !== "mine" && ownership !== "others") ||
        exception === undefined || exception === "mine" || exception === "none")) return false;
  return exception === undefined || (stage === "planned" && age === undefined &&
    (collection === "all" || collection === "outage" || collection === "unflagged") &&
    FILTERS.has(exception));
}

export function validOnboardingExceptions(
  page: OnboardingPage, filter: OnboardingException, selected: number, narrowedByReview: boolean,
  reason?: OnboardingQuery["reason"], ownership?: OnboardingQuery["ownership"],
): boolean {
  const counts = page.exceptionCounts;
  if (!exactRecord(counts, BUCKETS) ||
      BUCKETS.some(bucket => !Number.isSafeInteger(counts[bucket]) || counts[bucket] < 0)) return false;
  const active = counts.blocked + counts.ready + counts.scheduled;
  const overall = counts.none + active;
  const narrowed = narrowedByReview || reason !== undefined || ownership !== undefined;
  if (!Number.isSafeInteger(overall) || counts.mine > active ||
      ((reason !== undefined || ownership !== undefined) && counts.none !== 0) ||
      (ownership === "mine" && counts.mine !== active) ||
      (ownership === "others" && counts.mine !== 0) ||
      (narrowed ? overall > selected : overall !== selected) ||
      page.total !== (filter === "all" ? overall : counts[filter])) return false;

  const observed = { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 };
  let otherOwners = 0;
  for (const { exception } of page.items) {
    if (exception === null) {
      if (reason !== undefined || ownership !== undefined || (filter !== "all" && filter !== "none")) return false;
      observed.none++;
      continue;
    }
    if (!exactRecord(exception, ROW_FIELDS) ||
        !REASONS.has(exception.reason) || (reason !== undefined && exception.reason !== reason) ||
        !ACTIVE.includes(exception.retry) ||
        typeof exception.ownerId !== "string" || !OWNER_ID.test(exception.ownerId) ||
        typeof exception.mine !== "boolean" ||
        (ownership !== undefined && exception.mine !== (ownership === "mine")) ||
        (filter !== "all" && filter !== exception.retry && !(filter === "mine" && exception.mine))) return false;
    observed[exception.retry]++;
    if (exception.mine) observed.mine++;
    else otherOwners++;
  }
  return otherOwners <= active - counts.mine && BUCKETS.every(bucket => observed[bucket] <= counts[bucket]);
}
