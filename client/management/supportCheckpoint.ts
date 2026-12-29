import { unattendedBlockers, type UnattendedEvidence } from "../src/lib/unattended-readiness.ts";

export interface SyntheticSupportCheck {
  readonly organization: string;
  readonly device: string;
  readonly generation: number;
  // Each selection, permission or login lifetime has its own identity.
  readonly context: object;
  readonly report: string;
  readonly policyRevision: string;
  readonly evidence: UnattendedEvidence;
}

function sameBinding(baseline: SyntheticSupportCheck, current: SyntheticSupportCheck) {
  return baseline.context === current.context && baseline.organization === current.organization &&
    baseline.device === current.device && baseline.generation === current.generation;
}

function checkpointState(baseline: SyntheticSupportCheck, current: SyntheticSupportCheck) {
  if (!sameBinding(baseline, current)) return "invalidated";
  if (unattendedBlockers(current.evidence).length) return "blocked";
  if (current.report !== baseline.report || current.policyRevision !== baseline.policyRevision ||
      current.evidence.approval !== baseline.evidence.approval) return "changed";
  return null;
}

function completeIdentity(check: SyntheticSupportCheck) {
  return check.context !== null && typeof check.context === "object" &&
    Number.isSafeInteger(check.generation) && check.generation > 0 &&
    [check.organization, check.device, check.report, check.policyRevision]
      .every(value => typeof value === "string" && value.trim().length > 0);
}

export function createSyntheticSupportDispatch(
  initial: SyntheticSupportCheck,
  readLatest: () => Promise<SyntheticSupportCheck | null>,
  currentContext: () => object | null,
) {
  const baseline = { ...initial, evidence: { ...initial.evidence } };
  let attempted = false;
  let invalidation: ReturnType<typeof checkpointState> = null;
  const run = async (dispatch: () => void) => {
    if (attempted) return "duplicate";
    attempted = true;
    if (invalidation || currentContext() !== baseline.context) return invalidation ?? "invalidated";
    if (!completeIdentity(baseline) || unattendedBlockers(baseline.evidence).length) return "blocked";

    let latest: SyntheticSupportCheck | null;
    try {
      latest = await readLatest();
    } catch {
      latest = null;
    }
    if (invalidation || currentContext() !== baseline.context) return invalidation ?? "invalidated";
    if (!latest) return "unavailable";
    const state = checkpointState(baseline, latest);
    if (state) return state;

    dispatch();
    return "dispatched";
  };
  // Feed committed state changes here, including transitions that later revert.
  return Object.assign(run, {
    observe(current: SyntheticSupportCheck | null) {
      invalidation ??= current ? checkpointState(baseline, current) : "invalidated";
    },
  });
}
