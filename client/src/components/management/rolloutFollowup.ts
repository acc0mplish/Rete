import type { BulkPreflightPage, DeviceOs } from "./contracts.ts";
import { rolloutAction, type RolloutAction } from "./rolloutAction.ts";
import { rolloutPlan } from "./rolloutPlan.ts";
import { rolloutReport, type ReportOutcome } from "./rolloutReport.ts";

export type FollowupRow = {
  id: string;
  generation: number;
  os: DeviceOs;
  arch: string;
  target: string;
  stage: number;
  before: string;
  after: string | null;
  receivedAt: string | null;
  outcome: ReportOutcome;
  action?: RolloutAction;
};

export type RolloutFollowup = {
  baselineAt: string;
  asOf: string;
  excluded: number;
  rows: FollowupRow[];
};

export function rolloutFollowup(original: BulkPreflightPage, current: BulkPreflightPage): RolloutFollowup | null {
  if (original.scopeRevision !== current.scopeRevision) return null;
  const baseline = rolloutPlan(original);
  const latest = rolloutPlan(current);
  if (!baseline || !latest || latest.total !== baseline.total) return null;

  const asOfMillis = Date.parse(latest.asOf);
  if (asOfMillis < Date.parse(baseline.asOf)) return null;
  for (const [index, item] of current.items.entries()) {
    const receivedAt = item.versionEvidence?.receivedAt;
    if (item.id !== original.items[index].id || (receivedAt && Date.parse(receivedAt) > asOfMillis)) return null;
  }

  const rows: FollowupRow[] = [];
  for (const { os, arch, target, stages } of baseline.groups) {
    for (const [stage, devices] of stages.entries()) {
      for (const { id, generation, version, index } of devices) {
        const item = current.items[index];
        const outcome = rolloutReport({ generation, os, arch, target, asOf: baseline.asOf }, item);
        const evidence = outcome === "met" || outcome === "below" ? item.versionEvidence : null;
        rows.push({
          id, generation, os, arch, target, stage, before: version, outcome,
          after: evidence?.version ?? null,
          receivedAt: evidence?.receivedAt ?? null,
          ...(outcome === "unverified" ? { action: rolloutAction(item) } : {}),
        });
      }
    }
  }
  return { baselineAt: baseline.asOf, asOf: latest.asOf, excluded: baseline.excluded.length, rows };
}
