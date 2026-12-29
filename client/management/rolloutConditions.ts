import { validTimestamp } from "./groupHealth.ts";
import type { FollowupRow } from "../src/components/management/rolloutFollowup.ts";

export type InstallationEvidence = {
  id: string;
  generation: number;
  startedAt?: string;
  finishedAt?: string;
  outcome: "recovered" | "failed" | "held" | "cancelled" | "mismatch";
};

export type StageInstallationEvidence = {
  approvedAt?: string;
  devices: readonly InstallationEvidence[];
};

const PILOT_WINDOW_MS = 15 * 60 * 1000;

export function rolloutConditions(
  rows: readonly FollowupRow[],
  baselineAt: string,
  asOf: string,
  evidence?: StageInstallationEvidence,
) {
  const pilot = rows[0]?.stage === 0;
  const total = rows.length;
  const required = pilot ? total : Math.floor(total * 95 / 100) + 1;
  const validWindow = validTimestamp(baselineAt) && validTimestamp(asOf) && baselineAt <= asOf;
  const approvedAt = evidence?.approvedAt;
  const approved = validWindow && validTimestamp(approvedAt) && baselineAt <= approvedAt && approvedAt <= asOf;
  const devices = new Map<string, InstallationEvidence>();
  const duplicates = new Set<string>();
  for (const device of evidence?.devices ?? []) {
    if (devices.has(device.id)) duplicates.add(device.id);
    devices.set(device.id, device);
  }

  let earliestStart: string | undefined;
  let latestStart: string | undefined;
  let missingStart = 0;
  const recoveries: string[] = [];
  let failed = 0;
  let unresolved = 0;
  let held = 0;

  for (const row of rows) {
    const device = devices.get(row.id);
    const changed = row.outcome === "changed";
    if (changed) held++;
    if (!device || duplicates.has(row.id) || row.generation !== device.generation) {
      missingStart++;
      unresolved++;
      continue;
    }

    const { startedAt, finishedAt, outcome } = device;
    const hasStart = validWindow && validTimestamp(startedAt) && baselineAt <= startedAt && startedAt <= asOf;
    if (hasStart) {
      if (!earliestStart || startedAt < earliestStart) earliestStart = startedAt;
      if (!latestStart || startedAt > latestStart) latestStart = startedAt;
    } else {
      missingStart++;
    }

    if (outcome === "held" || outcome === "cancelled" || outcome === "mismatch") {
      if (!changed) held++;
      continue;
    }
    if (!hasStart || !approved || approvedAt > startedAt ||
      !validTimestamp(finishedAt) || finishedAt < startedAt || finishedAt > asOf ||
      (row.outcome !== "met" && row.outcome !== "below")) {
      unresolved++;
      continue;
    }

    if (outcome === "failed") {
      failed++;
    } else if (outcome !== "recovered" || row.outcome !== "met" ||
      !validTimestamp(row.receivedAt) || row.receivedAt < startedAt || row.receivedAt > asOf) {
      unresolved++;
    } else {
      recoveries.push(finishedAt > row.receivedAt ? finishedAt : row.receivedAt);
    }
  }

  const pilotDeadline = pilot && earliestStart && missingStart === 0
    ? Date.parse(earliestStart) + PILOT_WINDOW_MS : null;
  const late = pilotDeadline === null ? 0
    : recoveries.filter(recoveredAt => Date.parse(recoveredAt) > pilotDeadline).length;
  const succeeded = recoveries.length - late;
  const complete = total > 0 && (!pilot || total === 5) && succeeded + failed + late === total;
  const missesPolicy = total > 0 && (total - failed - late < required || (!pilot && failed * 100 >= total * 5));
  const status = held > 0 || missesPolicy ? "held" : complete ? "met" : "unknown";

  return {
    status, pilot, total, required, approved, earliestStart, latestStart, missingStart, unresolved, held,
    results: complete ? { succeeded, failed, late } : null,
  } as const;
}
