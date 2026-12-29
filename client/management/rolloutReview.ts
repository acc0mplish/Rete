export const rolloutOutcomes = ["waiting", "in-progress", "failed", "unreported", "checking", "success"] as const;
type Outcome = typeof rolloutOutcomes[number];

type Target = Readonly<{ id: string; generation: number }>;
type ReviewTarget = Target & Readonly<{
  registration: "current" | "replaced" | "scope-changed";
  outcome: Outcome;
  reason: string | null;
  attempt: number | null;
  sequence: number | null;
  receivedAt: string | null;
  evidenceBacked: boolean;
}>;

export type RolloutScope = Readonly<{ principalId: string; scopeRevision: string }>;
export type RolloutRetryRecord = Readonly<{
  operationId: string;
  reason: string;
  createdAt: string;
  targets: readonly Target[];
}>;
export type RolloutAdmissionRecord = Target & Readonly<{
  operationId: string;
  decidedAt: string;
  decision: "simulated" | "role-revoked" | "device-paused" | "scope-changed" |
    "registration-changed" | "device-unavailable" | "target-excluded";
}>;
export type RolloutReviewProjection = RolloutScope & Readonly<{
  operationId: string;
  siteId: string;
  group: string | null;
  snapshotHash: string;
  cutoffAt: string;
  asOf: string;
  targetCount: number;
  counts: Readonly<Record<Outcome | "total", number>>;
  unbacked: number;
  block: "actor-changed" | "registration-changed" | null;
  targets: readonly ReviewTarget[];
  retries: readonly RolloutRetryRecord[];
  admissions?: readonly RolloutAdmissionRecord[];
}>;
export type RolloutRetrySelection = RolloutScope & Readonly<{
  operationId: string;
  snapshotHash: string;
  reason: string;
  targets: readonly (Target & Readonly<{ attempt: number }>)[];
}>;

export function inReviewScope(review: RolloutReviewProjection, scope: RolloutScope | null) {
  return scope?.principalId === review.principalId && scope.scopeRevision === review.scopeRevision;
}

export function retryReasons(review: RolloutReviewProjection) {
  return [...new Set(review.targets.flatMap(row =>
    row.registration === "current" && row.evidenceBacked && row.outcome === "failed" &&
    row.reason && row.attempt !== null ? [row.reason] : []))];
}

export function prepareRolloutRetry(
  review: RolloutReviewProjection, scope: RolloutScope | null, operationId: string,
  reason: string, ids: ReadonlySet<string>,
): RolloutRetrySelection | null {
  if (!inReviewScope(review, scope) || review.block || !ids.size) return null;
  const targets = [];
  for (const row of review.targets) {
    if (!ids.has(row.id)) continue;
    if (row.registration !== "current" || !row.evidenceBacked || row.outcome !== "failed" ||
        row.reason !== reason || !reason || row.attempt === null) return null;
    targets.push(Object.freeze({ id: row.id, generation: row.generation, attempt: row.attempt }));
  }
  if (ids.size !== targets.length) return null;
  return Object.freeze({ operationId, snapshotHash: review.snapshotHash, reason,
    principalId: review.principalId, scopeRevision: review.scopeRevision, targets: Object.freeze(targets) });
}
