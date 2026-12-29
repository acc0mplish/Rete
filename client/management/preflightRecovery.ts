import type { BulkPreflightItem, BulkPreflightPage, DeviceOs } from "../src/components/management/contracts.ts";
import { validBulkPreflightItem } from "./bulkPreflight.ts";
import { validTimestamp } from "./groupHealth.ts";
import { rolloutReason, type RolloutReason } from "../src/components/management/rolloutCandidates.ts";
import { checkReasons, type CheckReason } from "../src/components/management/preflightTriage.ts";

export type RecoveryAction = CheckReason | "architecture" | "target" | "build";

export type RecoveryRow = {
  id: string;
  generation: number;
} & (
  | { kind: "unverified" }
  | { kind: "checked"; os: DeviceOs; reason: RolloutReason | null; actions: readonly RecoveryAction[] }
);

export type RecoveryHistory = Map<string, "retired" | { receivedAt: string; report: string | null }>;

export function originalReadiness(original: BulkPreflightPage, history?: RecoveryHistory) {
  // Rendering the baseline must not commit it as a new observation.
  return preflightRecovery(original, original, new Map(history));
}

function reportKey({ os, status, preflight, versionEvidence }: BulkPreflightItem) {
  const fields = (value: object | null | undefined) => Object.entries(value ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify([os, status, fields(preflight), fields(versionEvidence)]);
}

export function preflightRecovery(
  original: BulkPreflightPage, current = original, history: RecoveryHistory = new Map(),
): RecoveryRow[] {
  const validPage = current?.scopeRevision === original.scopeRevision && Array.isArray(current?.items) &&
    validTimestamp(original.asOf) && validTimestamp(current.asOf) && current.asOf >= original.asOf;
  return original.items.map((baseline, index): RecoveryRow => {
    const { id, generation } = baseline;
    const item = current?.items?.[index];
    const key = JSON.stringify([original.scopeRevision, id, generation]);
    const previous = history.get(key);
    const rejected: RecoveryRow = { id, generation, kind: "unverified" };
    if (!validPage || previous === "retired" ||
        !validBulkPreflightItem(baseline, Date.parse(original.asOf), true)) return rejected;

    const before = baseline.versionEvidence?.receivedAt;
    const highWater = before && (!previous || before > previous.receivedAt) ? before : previous?.receivedAt;
    function revoke(receivedAt = highWater) {
      if (receivedAt) history.set(key, { receivedAt, report: null });
      return rejected;
    }
    if (item?.id !== id) {
      return current.items.some(row => row?.id === id) ? rejected : revoke();
    }
    if (!validBulkPreflightItem(item, Date.parse(current.asOf), true)) return revoke();
    if (item.generation !== generation) {
      if (item.generation > generation) history.set(key, "retired");
      return rejected;
    }

    const after = item.versionEvidence?.receivedAt;
    if (highWater && (!after || after < highWater)) return revoke();
    if (after) {
      if (after > current.asOf) return revoke();
      const report = reportKey(item);
      if (item.status === "stale" || (after === before && report !== reportKey(baseline)) ||
          (after === previous?.receivedAt && report !== previous.report)) {
        return revoke(after);
      }
      history.set(key, { receivedAt: after, report });
    }

    const reason = rolloutReason(item);
    const actions: RecoveryAction[] = checkReasons(item);
    if (reason === "architecture" || reason === "target") actions.push(reason);
    if (reason === "source" || reason === "evidence") actions.push("build");
    return { id, generation, kind: "checked", os: item.os, reason, actions };
  });
}
