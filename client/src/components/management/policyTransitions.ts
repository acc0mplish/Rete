import { validTimestamp } from "../../../management/groupHealth.ts";
import type { PolicyFeatureRow } from "./policyFeatures.ts";

export type TransitionKind = "both" | "feature" | "policy" | "same" | "unknown";

type UnavailableReason = "no-previous" | "gap" | "clock" | "current-missing" | "previous-missing";

type PolicyDelta =
  | { kind: "unknown"; previous: null; reason: UnavailableReason }
  | { kind: Exclude<TransitionKind, "unknown">; previous: PolicyFeatureRow; reason: null };

function unavailable(reason: UnavailableReason): PolicyDelta {
  return { kind: "unknown", previous: null, reason };
}

export function policyDeltas(rows: readonly PolicyFeatureRow[]): PolicyDelta[] {
  return rows.map((row) => {
    const previous = rows.find((candidate) =>
      candidate.module === row.module && candidate.sequence === row.sequence - 1);
    if (!previous) {
      const hasOlderReport = rows.some((candidate) =>
        candidate.module === row.module && candidate.sequence < row.sequence);
      return unavailable(hasOlderReport ? "gap" : "no-previous");
    }
    if (!validTimestamp(row.receivedAt) || !validTimestamp(previous.receivedAt) ||
        Date.parse(previous.receivedAt) > Date.parse(row.receivedAt)) {
      return unavailable("clock");
    }
    if (row.status === null || row.effective === null) return unavailable("current-missing");
    if (previous.status === null || previous.effective === null) return unavailable("previous-missing");

    const featureChanged = row.status !== previous.status;
    const policyChanged = row.effective !== previous.effective;
    if (featureChanged && policyChanged) return { kind: "both", previous, reason: null };
    if (featureChanged) return { kind: "feature", previous, reason: null };
    if (policyChanged) return { kind: "policy", previous, reason: null };
    return { kind: "same", previous, reason: null };
  });
}

export function policyTransitions(rows: readonly PolicyFeatureRow[]): TransitionKind[] {
  return policyDeltas(rows).map(({ kind }) => kind);
}
