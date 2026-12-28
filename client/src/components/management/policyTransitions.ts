import type { PolicyFeatureRow } from "./policyFeatures.ts";

export type TransitionKind = "both" | "feature" | "policy" | "same" | "unknown";

export function policyTransitions(rows: readonly PolicyFeatureRow[]): TransitionKind[] {
  return rows.map((row) => {
    const previous = rows.find((candidate) =>
      candidate.module === row.module && candidate.sequence === row.sequence - 1);
    if (!previous || row.status === null || row.effective === null ||
        previous.status === null || previous.effective === null ||
        Date.parse(previous.receivedAt) > Date.parse(row.receivedAt)) return "unknown";

    const featureChanged = row.status !== previous.status;
    const policyChanged = row.effective !== previous.effective;
    if (featureChanged && policyChanged) return "both";
    if (featureChanged) return "feature";
    if (policyChanged) return "policy";
    return "same";
  });
}
